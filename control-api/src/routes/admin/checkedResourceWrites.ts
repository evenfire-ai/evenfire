import type { Request } from 'express'
import type { K8sGateway } from '../../k8s.js'
import { withEffectCheck } from '../../services/identity/adminEffect.js'
import type { ClerumResourceType } from '../../types.js'

// Writes of a route to a custom resource. The administrator is checked right
// before each attempt reaches Kubernetes. For an old account the gateway gets the
// same arguments as before there was a check.

export function createResourceAsAdmin(
  req: Request,
  gateway: K8sGateway,
  plural: ClerumResourceType,
  body: Parameters<K8sGateway['createResource']>[1],
  namespace: string
): Promise<unknown> {
  return withEffectCheck(req, check =>
    check
      ? gateway.createResource(plural, body, namespace, { beforeKubernetesWrite: check })
      : gateway.createResource(plural, body, namespace)
  )
}

export function updateResourceAsAdmin(
  req: Request,
  gateway: K8sGateway,
  ...args: Parameters<K8sGateway['updateResource']>
): Promise<unknown> {
  const [plural, name, body, namespace, options] = args
  return withEffectCheck(req, check =>
    check
      ? gateway.updateResource(plural, name, body, namespace, {
          ...options,
          beforeKubernetesWrite: check,
        })
      : gateway.updateResource(...args)
  )
}

export function deleteResourceAsAdmin(
  req: Request,
  gateway: K8sGateway,
  plural: ClerumResourceType,
  name: string,
  namespace: string
): Promise<unknown> {
  return withEffectCheck(req, check =>
    check
      ? gateway.deleteResource(plural, name, namespace, undefined, check)
      : gateway.deleteResource(plural, name, namespace)
  )
}
