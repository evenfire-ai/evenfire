import { K8sGateway } from '../../src/k8s.js'
import type { TemporaryKubernetesApi } from './temporaryKubernetesApi.js'

/** The production gateway, connected to a started `TemporaryKubernetesApi`. */
export function gatewayTo(api: TemporaryKubernetesApi): K8sGateway {
  const prior = process.env.KUBECONFIG
  process.env.KUBECONFIG = api.kubeconfig()
  try {
    return new K8sGateway()
  } finally {
    if (prior === undefined) delete process.env.KUBECONFIG
    else process.env.KUBECONFIG = prior
  }
}
