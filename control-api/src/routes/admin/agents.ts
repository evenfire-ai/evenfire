import { Router } from 'express'
import { config } from '../../config.js'
import { withTransaction } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import { addSubjectsToAgentListChannels } from '../../services/communicationChannelGrantPropagation.js'
import {
  countActiveUsersWithoutAgent,
  listGrantableSubjects,
  listSubjectsWithoutAgent,
} from '../../services/directory/agentAccess.js'
import {
  grantAgentAdditively,
  listTeamsByAgent,
  listUsersByAgent,
  setAgentTeams,
  setAgentUsers,
} from '../../services/directory/index.js'
import { K8sNotFoundError } from '../../services/resourceService.js'
import { sendChannelAccessPropagationError } from './agentGrants.js'

type SubjectIds = { userIds: string[]; teamIds: string[] }

/** The subjects of a batch grant without repeats, or null when the body is malformed or empty. */
function readBatchSubjects(body: unknown): SubjectIds | null {
  const { userIds, teamIds } = (body ?? {}) as Record<string, unknown>
  if (!Array.isArray(userIds) || !Array.isArray(teamIds)) return null
  const ids = [...userIds, ...teamIds]
  if (ids.length === 0 || !ids.every(id => typeof id === 'string')) return null
  // The channel lists are compared as text with the lower-case ids of PostgreSQL.
  const unique = (values: string[]) => [...new Set(values.map(id => id.toLowerCase()))]
  return { userIds: unique(userIds), teamIds: unique(teamIds) }
}

/** Adds the subjects who do not hold the agent yet to the agent's list channels. */
async function addNewSubjectsToChannels(
  gateway: K8sGateway,
  agentName: string,
  grantable: SubjectIds
): Promise<void> {
  await addSubjectsToAgentListChannels({
    gateway,
    agentNames: [agentName],
    subjects: await listSubjectsWithoutAgent(agentName, grantable),
  })
}

export function createAdminAgentsRouter(gateway: K8sGateway): Router {
  const router = Router()

  router.get('/admin/agents/:agentName/users', async (req, res, next) => {
    try {
      const [items, activeMembersWithoutAgent] = await Promise.all([
        listUsersByAgent(req.params.agentName),
        countActiveUsersWithoutAgent(req.params.agentName),
      ])
      res.status(200).json({ items, activeMembersWithoutAgent })
    } catch (error) {
      next(error)
    }
  })

  router.get('/admin/agents/:agentName/teams', async (req, res, next) => {
    try {
      res.status(200).json({ items: await listTeamsByAgent(req.params.agentName) })
    } catch (error) {
      next(error)
    }
  })

  /**
   * Replace the full set of users authorized for this agent.
   * Body: { userIds: string[] }
   * Semantics: destructive (matches PUT /admin/users/:userId/agents).
   * Called by Control UI when creating or editing a Host.
   */
  router.put('/admin/agents/:agentName/users', async (req, res, next) => {
    try {
      const userIds = Array.isArray(req.body?.userIds) ? req.body.userIds.map(String) : []
      await addNewSubjectsToChannels(
        gateway,
        req.params.agentName,
        await listGrantableSubjects({ userIds, teamIds: [] })
      )
      res
        .status(200)
        .json(
          await setAgentUsers(
            req.params.agentName,
            userIds,
            (req as UiAuthedRequest).adminAuth!.sub
          )
        )
    } catch (error) {
      if (sendChannelAccessPropagationError(res, error)) return
      next(error)
    }
  })

  /**
   * Replace the full set of teams authorized for this agent.
   * Body: { teamIds: string[] }
   * Semantics: destructive (matches PUT /admin/teams/:teamId/agents).
   */
  router.put('/admin/agents/:agentName/teams', async (req, res, next) => {
    try {
      const teamIds = Array.isArray(req.body?.teamIds) ? req.body.teamIds.map(String) : []
      await addNewSubjectsToChannels(
        gateway,
        req.params.agentName,
        await listGrantableSubjects({ userIds: [], teamIds })
      )
      res
        .status(200)
        .json(
          await setAgentTeams(
            req.params.agentName,
            teamIds,
            (req as UiAuthedRequest).adminAuth!.sub
          )
        )
    } catch (error) {
      if (sendChannelAccessPropagationError(res, error)) return
      next(error)
    }
  })

  /**
   * Give the agent to several users and teams at once.
   * Body: { userIds: string[], teamIds: string[] }
   * Semantics: additive. It removes nobody, and all of them get the agent or
   * none does.
   */
  router.post('/admin/agents/:agentName/grants', async (req, res, next) => {
    try {
      const { agentName } = req.params
      const subjects = readBatchSubjects(req.body)
      if (!subjects) {
        res.status(422).json({ error: 'invalid_agent_grant_request' })
        return
      }
      const grantable = await listGrantableSubjects(subjects)
      const refused = {
        userIds: subjects.userIds.filter(id => !grantable.userIds.includes(id)),
        teamIds: subjects.teamIds.filter(id => !grantable.teamIds.includes(id)),
      }
      if (refused.userIds.length > 0 || refused.teamIds.length > 0) {
        res.status(422).json({ error: 'access_subject_not_found', ...refused })
        return
      }

      const host = (await gateway.getResource('hosts', agentName, config.hostsNamespace)) as {
        spec?: { contextRef?: string }
      }
      await addNewSubjectsToChannels(gateway, agentName, subjects)
      // Everything slow is done: the transaction holds the inserts only.
      await withTransaction(db =>
        grantAgentAdditively({
          db,
          agentName,
          contextRef: host.spec?.contextRef?.trim() || null,
          subjects: { kind: 'listed', ...subjects },
          operatorSub: (req as UiAuthedRequest).adminAuth!.sub,
          detailRef: null,
        })
      )
      res.status(200).json({ agentName, ...subjects })
    } catch (error) {
      if (sendChannelAccessPropagationError(res, error)) return
      if (error instanceof K8sNotFoundError) {
        res.status(404).json({ error: 'agent_not_found' })
        return
      }
      next(error)
    }
  })

  return router
}
