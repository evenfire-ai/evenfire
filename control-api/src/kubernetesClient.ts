import * as k8s from '@kubernetes/client-node'
import {
  KubernetesWriteUnknownError,
  adminWriteDeadline,
} from './services/identity/adminWriteLimit.js'

const READS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Gives a write of an administrator with a member account a time limit. The check
 * of the administrator is right before it, so a write that waits for long would
 * happen long after the check. Everything else is sent as before.
 */
function limitWrites(http: k8s.HttpLibrary): k8s.HttpLibrary {
  return {
    send(request) {
      const read = READS.has(request.getHttpMethod().toString())
      const tooLate = read ? undefined : adminWriteDeadline()
      if (!tooLate) return http.send(request)
      if (tooLate.aborted) {
        const notSent = new Error('a write to Kubernetes was not sent: no time was left for it')
        return new k8s.Observable(Promise.reject(notSent))
      }
      const signal = request.getSignal()
      request.setSignal(signal ? AbortSignal.any([signal, tooLate]) : tooLate)
      const inTime = async <T>(work: Promise<T>) => {
        try {
          return await work
        } catch (error) {
          throw tooLate.aborted ? new KubernetesWriteUnknownError() : error
        }
      }
      const answer = async () => {
        const { httpStatusCode, headers, body } = await inTime(http.send(request).toPromise())
        // The body arrives later than the headers, and within the same limit.
        return new k8s.ResponseContext(httpStatusCode, headers, {
          text: () => inTime(body.text()),
          binary: () => inTime(body.binary()),
        })
      }
      return new k8s.Observable(answer())
    },
  }
}

/** As `makeApiClient` of the kubeconfig, with the time limit for administrators. */
export function kubernetesApiClient<T extends k8s.ApiType>(
  kubeconfig: k8s.KubeConfig,
  Api: k8s.ApiConstructor<T>
): T {
  const cluster = kubeconfig.getCurrentCluster()
  if (!cluster) throw new Error('No active cluster!')
  const { httpApi } = k8s.createConfiguration()
  return new Api(
    k8s.createConfiguration({
      baseServer: new k8s.ServerConfiguration(cluster.server, {}),
      authMethods: { default: kubeconfig },
      httpApi: limitWrites(httpApi),
    })
  )
}
