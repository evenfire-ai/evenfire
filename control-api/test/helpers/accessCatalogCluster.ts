import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { config } from '../../src/config.js'
import { seedAgentHost, seedAllowlistedContext } from '../fixtures/contextAllowlist.js'
import { MockGateway } from '../mockGateway.js'
import type { TemporaryKubernetesApi } from './temporaryKubernetesApi.js'

type Block = Record<string, unknown>

/** Writes resources into a temporary Kubernetes API in the shape their production writers give. */
export function catalogCluster(kube: TemporaryKubernetesApi) {
  // The writers work on the gateway fake; what they leave there is copied.
  const source = new MockGateway()
  async function copy(plural: 'contexts' | 'hosts', name: string, namespace: string, extra: Block) {
    const { metadata, spec } = (await source.getResource(plural, name, namespace)) as {
      metadata: Block
      spec: Block
    }
    kube.put(plural, namespace, {
      metadata: { ...metadata, ...(extra.metadata as Block) },
      spec: { ...spec, ...(extra.spec as Block) },
    })
  }

  return {
    async context(name: string, servers: string[], extra: Block = {}) {
      await seedAllowlistedContext(source, name, servers, config.contextsNamespace)
      await copy('contexts', name, config.contextsNamespace, extra)
    },
    async host(name: string, contextRef: string, extra: Block = {}) {
      await seedAgentHost(source, name, contextRef)
      await copy('hosts', name, config.hostsNamespace, extra)
    },
    /** Hand-written, as recipes below: no exported producer builds the whole resource. */
    server(name: string, spec: Block = {}) {
      const uid = randomUUID()
      kube.put('mcpservers', config.mcpServersNamespace, {
        metadata: { name, namespace: config.mcpServersNamespace, uid },
        spec: {
          image: 'example/mcp:1',
          transport: { type: 'streamableHttp', url: `https://${name}.example.com/mcp` },
          ...spec,
        },
      })
      return uid
    },
    recipe(name: string, resource: { metadata?: Block; spec?: Block; status?: Block } = {}) {
      kube.put('workflowrecipes', config.sandboxNamespace, {
        metadata: { name, namespace: config.sandboxNamespace, ...resource.metadata },
        spec: { ...resource.spec },
        ...(resource.status ? { status: resource.status } : {}),
      })
    },
  }
}

/** An answer of the apiserver with `status`. */
export const failsWith = (status: number) => (response: ServerResponse) => {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ kind: 'Status', code: status, message: 'injected' }))
}
export const neverAnswers = () => {}

/** `neverAnswers`, with the requests whose client is still waiting. */
export function unansweredReads() {
  const waiting = new Set<ServerResponse>()
  return {
    waiting,
    answer: (response: ServerResponse) => {
      waiting.add(response)
      response.once('close', () => waiting.delete(response))
    },
  }
}
