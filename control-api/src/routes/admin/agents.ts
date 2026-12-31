import { type Request, Router } from 'express'
import { config } from '../../config.js'
import { type DbTransactionClient, withTransaction } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import { addSubjectsToAgentListChannels } from '../../services/communicationChannelGrantPropagation.js'
import {
  AgentGrantPreconditionError,
  countActiveUsersWithoutAgent,
  listAgentUserIds,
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
import { actingAdmin } from '../../services/identity/adminActor.js'
import { adminRoute, withEffectCheck, writeAsAdmin } from '../../services/identity/adminEffect.js'
import { adminSessionOf } from '../../services/identity/adminSession.js'
import { replacePeople } from '../../services/identity/replacePeople.js'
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

/**
 * Adds the subjects who do not hold the agent yet to the agent's list channels.
 *
 * The three writes below begin with it. They declare `database`, because not every
 * success writes a channel; each channel is checked by itself. An entry that stays
 * after a refusal lets nobody in who does not have the agent. The grant is their
 * last effect, and its commit the point of no return.
 */
async function addNewSubjectsToChannels(
  req: Request,
  gateway: K8sGateway,
  agentName: string,
  grantable: SubjectIds
): Promise<void> {
  const subjects = await listSubjectsWithoutAgent(agentName, grantable)
  await withEffectCheck(req, (...check) =>
    addSubjectsToAgentListChannels({ gateway, agentNames: [agentName], subjects }, ...check)
  )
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
  router.put(
    '/admin/agents/:agentName/users',
    adminRoute('database', async (req, res) => {
      try {
        const userIds = Array.isArray(req.body?.userIds) ? req.body.userIds.map(String) : []
        await addNewSubjectsToChannels(
          req,
          gateway,
          req.params.agentName,
          await listGrantableSubjects({ userIds, teamIds: [] })
        )
        const admin = actingAdmin((req as UiAuthedRequest).adminAuth!)
        const { agentName } = req.params
        const replaced = await replacePeople(adminSessionOf(req)!.proof ?? 'old_account', userIds, {
          read: () => listAgentUserIds(agentName),
          replace: (...within) => setAgentUsers(agentName, userIds, admin, ...within),
          isOtherList: error => error instanceof AgentGrantPreconditionError,
        })
        res.status(200).json(replaced)
      } catch (error) {
        if (sendChannelAccessPropagationError(res, error)) return
        throw error
      }
    })
  )

  /**
   * Replace the full set of teams authorized for this agent.
   * Body: { teamIds: string[] }
   * Semantics: destructive (matches PUT /admin/teams/:teamId/agents).
   */
  router.put(
    '/admin/agents/:agentName/teams',
    adminRoute('database', async (req, res) => {
      try {
        const teamIds = Array.isArray(req.body?.teamIds) ? req.body.teamIds.map(String) : []
        await addNewSubjectsToChannels(
          req,
          gateway,
          req.params.agentName,
          await listGrantableSubjects({ userIds: [], teamIds })
        )
        const { agentName } = req.params
        const admin = actingAdmin((req as UiAuthedRequest).adminAuth!)
        const updated = await writeAsAdmin(req, db =>
          db
            ? setAgentTeams(agentName, teamIds, admin, db)
            : setAgentTeams(agentName, teamIds, admin)
        )
        res.status(200).json(updated)
      } catch (error) {
        if (sendChannelAccessPropagationError(res, error)) return
        throw error
      }
    })
  )

  /**
   * Give the agent to several users and teams at once.
   * Body: { userIds: string[], teamIds: string[] }
   * Semantics: additive. It removes nobody, and all of them get the agent or
   * none does.
   */
  router.post(
    '/admin/agents/:agentName/grants',
    adminRoute('database', async (req, res) => {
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
        await addNewSubjectsToChannels(req, gateway, agentName, subjects)
        // Everything slow is done: the transaction holds the inserts only.
        const grant = (db: DbTransactionClient) =>
          grantAgentAdditively({
            db,
            agentName,
            contextRef: host.spec?.contextRef?.trim() || null,
            subjects: { kind: 'listed', ...subjects },
            operatorSub: actingAdmin((req as UiAuthedRequest).adminAuth!),
            detailRef: null,
          })
        await writeAsAdmin(req, db => (db ? grant(db) : withTransaction(grant)), {
          population: false,
          userIds: subjects.userIds,
        })
        res.status(200).json({ agentName, ...subjects })
      } catch (error) {
        if (sendChannelAccessPropagationError(res, error)) return
        if (error instanceof K8sNotFoundError) {
          res.status(404).json({ error: 'agent_not_found' })
          return
        }
        throw error
      }
    })
  )

  return router
}
