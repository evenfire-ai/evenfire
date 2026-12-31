import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as k8s from '@kubernetes/client-node'
import { once } from 'node:events'
import { type RequestListener, type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { kubernetesApiClient } from '../src/kubernetesClient.js'
import {
  KubernetesWriteUnknownError,
  withAdminWriteLimit,
  withSharedAdminWriteLimit,
} from '../src/services/identity/adminWriteLimit.js'

/** The real client in front of a server that answers late, in parts or never. */
describe('the time limit for a write to Kubernetes', () => {
  let server: Server
  let api: k8s.CustomObjectsApi
  let sent: number
  let answer: RequestListener

  beforeEach(async () => {
    sent = 0
    server = createServer((req, res) => {
      sent += 1
      answer(req, res)
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    const kubeconfig = new k8s.KubeConfig()
    kubeconfig.loadFromClusterAndUser(
      { name: 'fixture', server: `http://127.0.0.1:${port}`, skipTLSVerify: true },
      { name: 'fixture' }
    )
    api = kubernetesApiClient(kubeconfig, k8s.CustomObjectsApi)
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  const write = () =>
    api.deleteNamespacedCustomObject({
      group: 'example.test',
      version: 'v1',
      namespace: 'fixture',
      plural: 'things',
      name: 'one',
    })
  const inTime: RequestListener = (_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end('{"kind":"Status"}')
  }

  it('counts until the last byte of the answer', async () => {
    answer = (_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.write('{"kind":')
    }
    await expect(withAdminWriteLimit(() => 100, write)).rejects.toThrow(KubernetesWriteUnknownError)
  })

  it('stays as it is where the time of a transaction is longer', async () => {
    answer = () => {}
    const shared = () => withSharedAdminWriteLimit(() => 60_000, write)
    await expect(withAdminWriteLimit(() => 100, shared)).rejects.toThrow(
      KubernetesWriteUnknownError
    )
  })

  it('leaves nothing for a second write that shares it, which is not sent then', async () => {
    answer = () => {}
    await withAdminWriteLimit(
      () => 60_000,
      () =>
        withSharedAdminWriteLimit(
          () => 100,
          async restart => {
            await expect(write()).rejects.toThrow(KubernetesWriteUnknownError)
            await expect(write()).rejects.toThrow('was not sent')
            expect(sent).toBe(1)

            answer = inTime
            restart()
            await expect(write()).resolves.toEqual({ kind: 'Status' })
          }
        )
    )
  })

  it('is none for an old account, also in a transaction', async () => {
    answer = (req, res) => void setTimeout(() => inTime(req, res), 200)
    const shared = () => withSharedAdminWriteLimit(() => 50, write)
    await expect(withAdminWriteLimit(() => undefined, shared)).resolves.toEqual({ kind: 'Status' })
  })
})
