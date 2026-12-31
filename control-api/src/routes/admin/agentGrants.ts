import { type Response, Router } from 'express'
import type { DbTransactionClient } from '../../db.js'
import { safeErrorLogMessage } from '../../http/errorHandler.js'
import type { K8sGateway } from '../../k8s.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import { rootLogger } from '../../observability/logger.js'
import {
  ChannelAccessPropagationError,
  addSubjectsToAgentListChannels,
} from '../../services/communicationChannelGrantPropagation.js'
import {
  DeletedAgentHistoryLimitError,
  MAX_DELETED_ACCESS_HISTORY,
  accessValueSetsEqual,
  mergeActiveAgentUpdateWithDeletedHistory,
  partitionAccessValues,
} from '../../services/directory/accessReconciliation.js'
import { listGrantableSubjects } from '../../services/directory/agentAccess.js'
import { AgentGrantPreconditionError } from '../../services/directory/index.js'
import { type ActingAdmin, actingAdmin } from '../../services/identity/adminActor.js'
import { adminRoute, withEffectCheck, writeAsAdmin } from '../../services/identity/adminEffect.js'
import {
  loadAdminActiveAgentNames,
  sendAdminAccessReconciliationError,
} from './accessReconciliationResponse.js'

const log = rootLogger.child({ module: 'admin-agent-grants' })

/** Answers a grant that stopped because the agent's channels could not be updated. */
export function sendChannelAccessPropagationError(res: Response, error: unknown): boolean {
  if (!(error instanceof ChannelAccessPropagationError)) return false
  log.error(
    { channel: error.channel, err: safeErrorLogMessage(error.cause) },
    'agent grant stopped: the member lists of the agent channels were not updated'
  )
  res.status(503).json({ error: 'channel_access_propagation_failed', channel: error.channel })
  return true
}

type AgentGrantSnapshot = { agentNames: string[] } & Record<string, unknown>

export type AgentGrantRouteDefinition = {
  path: string
  idParameter: string
  /** Which list of a channel holds the id of the path. */
  subjectList: 'userIds' | 'teamIds'
  getCurrent: (id: string) => Promise<AgentGrantSnapshot>
  replace: (
    id: string,
    replacement: string[],
    operatorSub: ActingAdmin,
    expectedCurrent: string[],
    db?: DbTransactionClient
  ) => Promise<AgentGrantSnapshot>
}

function readGrantRequest(
  body: unknown
): { agentNames: string[]; expectedCurrent: string[] } | null {
  const value = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  if (!value || !Object.prototype.hasOwnProperty.call(value, 'expectedCurrentAgentNames'))
    return null
  if (
    !Array.isArray(value.agentNames) ||
    !Array.isArray(value.expectedCurrentAgentNames) ||
    !value.agentNames.every(item => typeof item === 'string') ||
    !value.expectedCurrentAgentNames.every(item => typeof item === 'string')
  ) {
    throw new TypeError('invalid_agent_grant_precondition')
  }
  return { agentNames: value.agentNames, expectedCurrent: value.expectedCurrentAgentNames }
}

export function registerAdminAgentGrantRoutes(
  router: Router,
  gateway: K8sGateway,
  definition: AgentGrantRouteDefinition
): void {
  const getId = (params: Record<string, string | undefined>) =>
    String(params[definition.idParameter] || '')

  router.get(definition.path, async (req, res, next) => {
    try {
      const base = await definition.getCurrent(getId(req.params))
      const partition = partitionAccessValues(
        base.agentNames,
        await loadAdminActiveAgentNames(gateway)
      )
      res.status(200).json({
        ...base,
        agentNames: partition.active,
        deletedAgentNames: partition.deleted,
        deletedHistoryLimit: MAX_DELETED_ACCESS_HISTORY,
      })
    } catch (error) {
      if (sendAdminAccessReconciliationError(res, error)) return
      next(error)
    }
  })

  // `database`, because not every success writes a channel. The channels come first
  // and are checked one by one; an entry that stays after a refusal lets nobody in
  // who does not have the agent. The grant is the last effect, and its commit the
  // point of no return.
  router.put(
    definition.path,
    adminRoute('database', async (req, res) => {
      try {
        const request = readGrantRequest(req.body)
        if (!request) {
          res.status(428).json({ error: 'agent_grant_precondition_required' })
          return
        }

        const id = getId(req.params)
        const [existing, activeAgentNames] = await Promise.all([
          definition.getCurrent(id),
          loadAdminActiveAgentNames(gateway),
        ])
        // This preliminary read supplies deleted-host history only after proving
        // it matches the complete client snapshot. The setter repeats the CAS
        // while holding the table lock, closing both ordinary races and ABA.
        if (!accessValueSetsEqual(existing.agentNames, request.expectedCurrent)) {
          throw new AgentGrantPreconditionError()
        }
        const replacement = mergeActiveAgentUpdateWithDeletedHistory(
          request.agentNames,
          activeAgentNames,
          partitionAccessValues(existing.agentNames, activeAgentNames).deleted
        )
        const addedAgentNames = replacement.filter(name => !existing.agentNames.includes(name))
        if (addedAgentNames.length > 0) {
          const subjects = await listGrantableSubjects({
            userIds: [],
            teamIds: [],
            [definition.subjectList]: [id],
          })
          await withEffectCheck(req, (...check) =>
            addSubjectsToAgentListChannels(
              { gateway, agentNames: addedAgentNames, subjects },
              ...check
            )
          )
        }
        const admin = actingAdmin((req as UiAuthedRequest).adminAuth!)
        const { expectedCurrent } = request
        const updated = await writeAsAdmin(
          req,
          db =>
            db
              ? definition.replace(id, replacement, admin, expectedCurrent, db)
              : definition.replace(id, replacement, admin, expectedCurrent),
          { population: false, userIds: definition.subjectList === 'userIds' ? [id] : [] }
        )
        const partition = partitionAccessValues(updated.agentNames, activeAgentNames)
        res.status(200).json({
          ...updated,
          agentNames: partition.active,
          deletedAgentNames: partition.deleted,
          deletedHistoryLimit: MAX_DELETED_ACCESS_HISTORY,
        })
      } catch (error) {
        if (error instanceof TypeError && error.message === 'invalid_agent_grant_precondition') {
          res.status(400).json({ error: 'invalid_agent_grant_precondition' })
          return
        }
        if (error instanceof DeletedAgentHistoryLimitError) {
          res.status(409).json({
            error: 'deleted_agent_history_limit_exceeded',
            deletedHistoryLimit: error.limit,
          })
          return
        }
        if (error instanceof AgentGrantPreconditionError) {
          res.status(412).json({ error: 'precondition_failed' })
          return
        }
        if (sendChannelAccessPropagationError(res, error)) return
        if (sendAdminAccessReconciliationError(res, error)) return
        throw error
      }
    })
  )
}
