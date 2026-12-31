import { Router } from 'express'
import type { K8sGateway } from '../../k8s.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import {
  mergeActiveUpdateWithDeletedHistory,
  partitionAccessValues,
} from '../../services/directory/accessReconciliation.js'
import {
  getTeamAgents,
  getTeamContexts,
  setTeamAgents,
  setTeamContexts,
} from '../../services/directory/index.js'
import { actingAdmin } from '../../services/identity/adminActor.js'
import { adminRoute, writeAsAdmin } from '../../services/identity/adminEffect.js'
import {
  loadAdminActiveContextIds,
  sendAdminAccessReconciliationError,
} from './accessReconciliationResponse.js'
import { registerAdminAgentGrantRoutes } from './agentGrants.js'

export function registerAdminTeamAccessRoutes(router: Router, gateway: K8sGateway): void {
  router.get('/admin/teams/:teamId/contexts', async (req, res, next) => {
    try {
      const base = await getTeamContexts(req.params.teamId)
      const partition = partitionAccessValues(
        base.contextIds,
        await loadAdminActiveContextIds(gateway)
      )
      res
        .status(200)
        .json({ ...base, contextIds: partition.active, deletedContextIds: partition.deleted })
    } catch (error) {
      if (sendAdminAccessReconciliationError(res, error)) return
      next(error)
    }
  })

  router.put(
    '/admin/teams/:teamId/contexts',
    adminRoute('database', async (req, res) => {
      try {
        const { teamId } = req.params
        const contextIds = Array.isArray(req.body?.contextIds)
          ? req.body.contextIds.map(String)
          : []
        const [existing, activeContextIds] = await Promise.all([
          getTeamContexts(teamId),
          loadAdminActiveContextIds(gateway),
        ])
        const replacement = mergeActiveUpdateWithDeletedHistory(
          contextIds,
          activeContextIds,
          partitionAccessValues(existing.contextIds, activeContextIds).deleted
        )
        const admin = actingAdmin((req as UiAuthedRequest).adminAuth!)
        const updated = await writeAsAdmin(req, db =>
          db
            ? setTeamContexts(teamId, replacement, admin, db)
            : setTeamContexts(teamId, replacement, admin)
        )
        const partition = partitionAccessValues(updated.contextIds, activeContextIds)
        res
          .status(200)
          .json({ ...updated, contextIds: partition.active, deletedContextIds: partition.deleted })
      } catch (error) {
        if (sendAdminAccessReconciliationError(res, error)) return
        throw error
      }
    })
  )

  registerAdminAgentGrantRoutes(router, gateway, {
    path: '/admin/teams/:teamId/agents',
    idParameter: 'teamId',
    subjectList: 'teamIds',
    getCurrent: getTeamAgents,
    replace: setTeamAgents,
  })
}
