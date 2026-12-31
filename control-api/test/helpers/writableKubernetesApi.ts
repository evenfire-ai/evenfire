import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { K8sGateway } from '../../src/k8s.js'

export type KubernetesObject = {
  metadata: Record<string, unknown> & { name: string; namespace?: string }
  [key: string]: unknown
}
type Body = KubernetesObject & {
  stringData?: Record<string, string>
  data?: Record<string, string>
  preconditions?: { uid?: string; resourceVersion?: string }
}

type Reason = 'NotFound' | 'AlreadyExists' | 'Conflict'
const refusal = (code: number, reason: Reason, message: string) => ({
  kind: 'Status',
  status: 'Failure',
  code,
  reason,
  message,
})

function merged(target: unknown, patch: unknown): unknown {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch
  const result = { ...(target as Record<string, unknown>) }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key]
    else result[key] = merged(result[key], value)
  }
  return result
}

/**
 * A Kubernetes API on 127.0.0.1 behind the real K8sGateway and its real client. It
 * stores any object in memory, asks for the version and the uid that a write names,
 * and tells what was written. TemporaryKubernetesApi is the one for reads.
 *
 * A call is named by its method and its object, for example `PUT hosts/trader`, and
 * a list by its kind, `GET hosts`.
 */
export class WritableKubernetesApi {
  /** Every write that was accepted, in order. */
  readonly writes: string[] = []
  /** Runs when a call is done, before its answer. The client waits for it. */
  afterCall: (call: string) => Promise<void> = async () => {}
  /** Whether an object says when it was created. Not every recording has a place for it. */
  tellsTime = false

  private readonly objects = new Map<string, KubernetesObject>()
  private readonly refusals: string[] = []
  private readonly server: Server
  private version = 0

  constructor() {
    this.server = createServer((request, response) => {
      this.handle(request, response).catch(error => response.destroy(error as Error))
    })
  }

  async start(): Promise<void> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }

  /** The real gateway. It reads this server from a file and nothing else. */
  async gateway(): Promise<K8sGateway> {
    const { port } = this.server.address() as AddressInfo
    // Without the second one, the client refuses a server without TLS.
    const cluster = { server: `http://127.0.0.1:${port}`, 'insecure-skip-tls-verify': true }
    const folder = await mkdtemp(join(tmpdir(), 'writable-kubernetes-api-'))
    const before = process.env.KUBECONFIG
    try {
      const file = join(folder, 'kubeconfig.json')
      await writeFile(
        file,
        JSON.stringify({
          apiVersion: 'v1',
          kind: 'Config',
          clusters: [{ name: 'fixture', cluster }],
          users: [{ name: 'fixture', user: {} }],
          contexts: [{ name: 'fixture', context: { cluster: 'fixture', user: 'fixture' } }],
          'current-context': 'fixture',
        })
      )
      process.env.KUBECONFIG = file
      return new K8sGateway()
    } finally {
      if (before === undefined) delete process.env.KUBECONFIG
      else process.env.KUBECONFIG = before
      await rm(folder, { recursive: true, force: true })
    }
  }

  /** Forgets everything. The versions start again, so that answers can be compared. */
  reset(): void {
    this.objects.clear()
    this.writes.length = 0
    this.refusals.length = 0
    this.afterCall = async () => {}
    this.version = 0
  }

  /** Puts an object there, as somebody else. */
  seed(plural: string, namespace: string, name: string, content: object): void {
    this.store(`${namespace}/${plural}/${name}`, { metadata: { name, namespace }, ...content })
  }

  remove(plural: string, namespace: string, name: string): void {
    this.objects.delete(`${namespace}/${plural}/${name}`)
  }

  /** The next write with this name is refused, because somebody else was faster. */
  conflictOnce(call: string): void {
    this.refusals.push(call)
  }

  private store(key: string, object: KubernetesObject, before?: KubernetesObject) {
    this.version += 1
    const { stringData, ...content } = object as Body
    const generation = Number(before?.metadata.generation ?? 0)
    const changed = JSON.stringify(before?.spec) !== JSON.stringify(content.spec)
    const stored = {
      ...content,
      ...(stringData && {
        data: Object.fromEntries(
          Object.entries(stringData).map(([name, value]) => [
            name,
            Buffer.from(value).toString('base64'),
          ])
        ),
      }),
      metadata: {
        ...content.metadata,
        uid: before?.metadata.uid ?? `uid-${this.version}`,
        resourceVersion: String(this.version),
        generation: changed || !before ? generation + 1 : generation,
        ...(this.tellsTime && {
          creationTimestamp:
            before?.metadata.creationTimestamp ??
            content.metadata.creationTimestamp ??
            new Date().toISOString(),
        }),
      },
    }
    this.objects.set(key, stored)
    return stored
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const { pathname } = new URL(request.url ?? '/', 'http://fixture.invalid')
    const [, namespace, plural, named] =
      /\/namespaces\/([^/]+)\/([^/]+)(?:\/([^/]+))?/.exec(pathname) ?? []
    const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString()) as Body) : null
    const method = request.method ?? 'GET'
    const name = named ?? (method === 'POST' ? body?.metadata.name : undefined)
    const call = `${method} ${plural}${name ? `/${name}` : ''}`

    const [status, answer] = this.answer(call, method, `${namespace}/${plural}/`, name, body)
    if (method !== 'GET' && status < 300) this.writes.push(call)
    await this.afterCall(call)
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(answer))
  }

  private answer(
    call: string,
    method: string,
    folder: string,
    name: string | undefined,
    body: Body | null
  ): [number, unknown] {
    if (!name) {
      const items = [...this.objects].filter(([key]) => key.startsWith(folder))
      return [200, { kind: 'List', metadata: {}, items: items.map(([, object]) => object) }]
    }
    const key = `${folder}${name}`
    const found = this.objects.get(key)
    if (method === 'POST') {
      if (found) return [409, refusal(409, 'AlreadyExists', `"${name}" already exists`)]
      return [201, this.store(key, body!)]
    }
    if (!found) return [404, refusal(404, 'NotFound', `"${name}" not found`)]
    if (method === 'GET') return [200, found]

    const refused = this.refusals.indexOf(call)
    if (refused >= 0) this.refusals.splice(refused, 1)
    const expected = method === 'DELETE' ? body?.preconditions : body?.metadata
    const differs = (['uid', 'resourceVersion'] as const).some(
      field => expected?.[field] !== undefined && expected[field] !== found.metadata[field]
    )
    if (refused >= 0 || differs) {
      return [409, refusal(409, 'Conflict', 'the object has been modified')]
    }
    if (method === 'DELETE') {
      this.objects.delete(key)
      return [200, { kind: 'Status', status: 'Success' }]
    }
    const next = method === 'PATCH' ? (merged(found, body) as KubernetesObject) : body!
    return [200, this.store(key, next, found)]
  }
}
