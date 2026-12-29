import { Router } from 'express'
import type { K8sGateway } from '../../../k8s.js'
import { createAuthMcpHostHeartbeatsRoutes } from './heartbeats.routes.js'
import { createAuthMcpHostIssueRoutes } from './issue.routes.js'
import { createAuthSessionCatalogRebuildsRoutes } from './sessionCatalogRebuilds.routes.js'

export function createAuthMcpHostRoutes(gateway: K8sGateway): Router {
  const router = Router()
  router.use(createAuthMcpHostIssueRoutes())
  router.use(createAuthMcpHostHeartbeatsRoutes())
  router.use(createAuthSessionCatalogRebuildsRoutes({ gateway }))
  return router
}
