/**
 * HCC's registration and follow-up of session catalog rebuilds. The far side
 * is a small control-api model (register supersedes the active rebuild, the
 * status read returns the latest one and times it out after a number of reads)
 * whose answers are built with the shared contract's builders; the informer
 * cache is a map the test updates the way the result-annotation patch would.
 */
import { describe, expect, it } from 'vitest'
import {
  REBUILD_REQUEST_ANNOTATION,
  REBUILD_RESULT_ANNOTATION,
  type RebuildError,
  type RebuildStatus,
  buildRebuildRegisterResponse,
  buildRebuildStatusResponse,
  buildUnknownNonceError,
  formatRebuildResultAnnotation,
} from '@clerum/session-catalog-contract'
import { SessionCatalogRebuildRegistrar } from './sessionCatalogRebuildRegistrar'
import type { HostCRD } from './types'

const N1 = '261202010101-aaaa0001'
const N2 = '261202010102-bbbb0002'
const HOST = 'agent-alpha'

interface Rebuild {
  nonce: string
  status: RebuildStatus
  error: RebuildError | null
  reads: number
}

/** control-api's HCC routes, reduced to what HCC observes. */
class FakeControlApi {
  readonly rebuilds: Rebuild[] = []
  readonly calls: Array<{ method: string; url: string; body?: unknown; auth?: string }> = []
  /** Reads of an active rebuild before the lazy timeout fails it (host never back). */
  timeoutAfterReads = Number.POSITIVE_INFINITY
  /** Whether a terminal transition lands in the informer cache (the result write). */
  writeResult = true
  hold: Promise<void> | null = null
  failNext = 0
  /** Calls whose answer is lost after control-api committed them (a transport error on the way back). */
  loseNextAnswer = 0

  constructor(private readonly cache: Map<string, HostCRD>) {}

  latest(): Rebuild | undefined {
    return (
      this.rebuilds.find(r => r.status === 'pending' || r.status === 'running') ??
      this.rebuilds.at(-1)
    )
  }

  finish(nonce: string, status: 'completed' | 'failed' | 'superseded', error: RebuildError | null) {
    const rebuild = this.rebuilds.find(r => r.nonce === nonce)!
    rebuild.status = status
    rebuild.error = error
    if (this.writeResult) this.annotateResult(rebuild)
  }

  annotateResult(rebuild: Rebuild): void {
    const host = this.cache.get(HOST)!
    this.cache.set(HOST, {
      ...host,
      annotations: {
        ...host.annotations,
        [REBUILD_RESULT_ANNOTATION]: formatRebuildResultAnnotation({
          nonce: rebuild.nonce,
          status: rebuild.status as 'completed' | 'failed' | 'superseded',
          rowCount: rebuild.status === 'completed' ? 3 : null,
          error: rebuild.error,
        }),
      },
    })
  }

  readonly fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
    this.calls.push({ method: init?.method ?? 'GET', url, body, auth })
    if (this.hold) await this.hold
    if (this.failNext > 0) {
      this.failNext -= 1
      throw new TypeError('fetch failed')
    }
    if (init?.method === 'POST') {
      const { nonce } = body as { nonce: string }
      let created = false
      let rebuild = this.rebuilds.find(r => r.nonce === nonce)
      if (!rebuild) {
        const active = this.rebuilds.find(r => r.status === 'pending' || r.status === 'running')
        if (active) this.finish(active.nonce, 'superseded', 'superseded')
        rebuild = { nonce, status: 'pending', error: null, reads: 0 }
        this.rebuilds.push(rebuild)
        created = true
      }
      const latest = this.latest()!
      if (this.loseNextAnswer > 0) {
        this.loseNextAnswer -= 1
        throw new TypeError('fetch failed')
      }
      return json(
        created ? 201 : 200,
        buildRebuildRegisterResponse({
          status: rebuild.status,
          latest: { nonce: latest.nonce, status: latest.status },
        })
      )
    }
    const latest = this.latest()
    if (!latest) return json(404, buildUnknownNonceError())
    if (latest.status === 'pending' || latest.status === 'running') {
      latest.reads += 1
      if (latest.reads >= this.timeoutAfterReads) this.finish(latest.nonce, 'failed', 'timeout')
    } else if (this.writeResult) {
      // Every terminal read rewrites the result annotation.
      this.annotateResult(latest)
    }
    return json(
      200,
      buildRebuildStatusResponse({
        nonce: latest.nonce,
        status: latest.status,
        attempt: 1,
        rowCount: latest.status === 'completed' ? 3 : null,
        error: latest.error,
        completedAt:
          latest.status === 'pending' || latest.status === 'running'
            ? null
            : '2026-12-02T00:00:00.000Z',
        needsRebuild: false,
      })
    )
  }) as typeof fetch

  posts(): string[] {
    return this.calls.filter(c => c.method === 'POST').map(c => (c.body as { nonce: string }).nonce)
  }

  gets(): number {
    return this.calls.filter(c => c.method === 'GET').length
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function hostWith(annotations: Record<string, string>): HostCRD {
  return {
    name: HOST,
    namespace: 'mcp-host',
    spec: { host: HOST, contextRef: 'ctx', secretRef: 'secret' },
    annotations,
  } as HostCRD
}

function setup() {
  const cache = new Map<string, HostCRD>()
  const api = new FakeControlApi(cache)
  const make = () =>
    new SessionCatalogRebuildRegistrar({
      controlApiBaseUrl: 'https://control-api.example',
      signToken: () => 'hcc-internal-token',
      getCachedHost: name => cache.get(name),
      fetchFn: api.fetch,
    })
  /** A watch event or resync: the cache holds the Host, the reconcile observes it. */
  const reconcile = async (
    registrar: SessionCatalogRebuildRegistrar,
    annotations?: Record<string, string>
  ) => {
    if (annotations) cache.set(HOST, hostWith(annotations))
    registrar.observe(cache.get(HOST)!)
    await registrar.idle(HOST)
  }
  return { cache, api, make, reconcile }
}

describe('SessionCatalogRebuildRegistrar', () => {
  it('U-C7-1: a new request nonce is registered once with the HCC token, then followed', async () => {
    const { api, make, reconcile } = setup()
    const registrar = make()
    await reconcile(registrar, { [REBUILD_REQUEST_ANNOTATION]: N1 })

    expect(api.calls).toEqual([
      {
        method: 'POST',
        url: 'https://control-api.example/api/v1/auth/session-catalog/rebuilds',
        body: { hostRef: HOST, nonce: N1 },
        auth: 'Bearer hcc-internal-token',
      },
    ])
    expect(registrar.snapshot(HOST)).toMatchObject({ posted: [N1], latestOpen: true })

    await reconcile(registrar)
    await reconcile(registrar)
    expect(api.posts()).toEqual([N1])
    expect(api.calls.at(-1)?.url).toBe(
      `https://control-api.example/api/v1/auth/session-catalog/rebuilds?hostRef=${HOST}`
    )
    expect(api.gets()).toBe(2)
  })

  it('U-C7-1b: a nonce registered after the boot read was already closed reopens the follow-up', async () => {
    const { api, cache, make, reconcile } = setup()
    // A finished rebuild from before this process: the boot read closes it.
    await reconcile(make(), { [REBUILD_REQUEST_ANNOTATION]: N1 })
    api.finish(N1, 'completed', null)
    const registrar = make()
    await reconcile(registrar)
    await reconcile(registrar)
    expect(registrar.snapshot(HOST)).toMatchObject({ bootstrapped: true, latestOpen: false })
    const reads = api.gets()

    await reconcile(registrar, {
      ...cache.get(HOST)!.annotations,
      [REBUILD_REQUEST_ANNOTATION]: N2,
    })
    expect(registrar.snapshot(HOST)).toMatchObject({ latestOpen: true })
    await reconcile(registrar)
    expect(api.gets()).toBe(reads + 1)
  })

  it('U-C7-2: after an HCC restart the same nonce is registered again (idempotent) and followed', async () => {
    const { api, make, reconcile } = setup()
    await reconcile(make(), { [REBUILD_REQUEST_ANNOTATION]: N1 })
    const restarted = make()
    await reconcile(restarted)
    expect(api.posts()).toEqual([N1, N1])
    expect(api.rebuilds).toHaveLength(1)
    expect(restarted.snapshot(HOST)).toMatchObject({ latestOpen: true })
    await reconcile(restarted)
    expect(api.gets()).toBe(1)
  })

  it('U-C7-3 / U-C7-8: changes during a call in flight collapse into one more pass with the newest value', async () => {
    const { api, cache, make } = setup()
    const registrar = make()
    let release!: () => void
    api.hold = new Promise<void>(resolve => {
      release = resolve
    })
    cache.set(HOST, hostWith({ [REBUILD_REQUEST_ANNOTATION]: N1 }))
    registrar.observe(cache.get(HOST)!)
    // Two more reconciles while the first POST is held: one with N1 again, one with N2.
    registrar.observe(cache.get(HOST)!)
    cache.set(HOST, hostWith({ [REBUILD_REQUEST_ANNOTATION]: N2 }))
    registrar.observe(cache.get(HOST)!)
    expect(api.calls).toHaveLength(1)
    api.hold = null
    release()
    await registrar.idle(HOST)

    // One POST of N1, one final pass that posts N2; never two calls at once.
    expect(api.posts()).toEqual([N1, N2])
    expect(api.rebuilds.map(r => [r.nonce, r.status])).toEqual([
      [N1, 'superseded'],
      [N2, 'pending'],
    ])
  })

  it('U-C7-4 / H11c: with the Host never back, reads continue until control-api times the rebuild out and the result lands', async () => {
    const { api, cache, make, reconcile } = setup()
    api.timeoutAfterReads = 3
    const registrar = make()
    await reconcile(registrar, { [REBUILD_REQUEST_ANNOTATION]: N1 })
    for (let i = 0; i < 6; i += 1) await reconcile(registrar)

    expect(api.rebuilds[0]).toMatchObject({ status: 'failed', error: 'timeout' })
    expect(cache.get(HOST)?.annotations?.[REBUILD_RESULT_ANNOTATION]).toBe(`${N1}:failed:0:timeout`)
    // Three reads reach the timeout; nothing after it.
    expect(api.gets()).toBe(3)
    expect(registrar.snapshot(HOST)).toMatchObject({ latestOpen: false })
  })

  it('U-C7-5 / H25 / K4: a request annotation back to an older nonce is not posted again, with no POST/GET oscillation', async () => {
    const { api, cache, make, reconcile } = setup()
    const registrar = make()
    await reconcile(registrar, { [REBUILD_REQUEST_ANNOTATION]: N1 })
    await reconcile(registrar, { [REBUILD_REQUEST_ANNOTATION]: N2 })
    api.finish(N2, 'completed', null)
    await reconcile(registrar)
    expect(registrar.snapshot(HOST)).toMatchObject({ latestOpen: false })
    const reads = api.gets()
    // GitOps puts N1 back, then N2 again.
    await reconcile(registrar, {
      ...cache.get(HOST)!.annotations,
      [REBUILD_REQUEST_ANNOTATION]: N1,
    })
    await reconcile(registrar)
    await reconcile(registrar, {
      ...cache.get(HOST)!.annotations,
      [REBUILD_REQUEST_ANNOTATION]: N2,
    })
    await reconcile(registrar)
    expect(api.posts()).toEqual([N1, N2])
    expect(api.gets()).toBe(reads)
  })

  it('U-C7-7 / H31: an old nonce answered superseded keeps following the newer open rebuild', async () => {
    const { api, cache, make, reconcile } = setup()
    // N2 is the open one (registered before an HCC restart); the request went back to N1.
    await reconcile(make(), { [REBUILD_REQUEST_ANNOTATION]: N1 })
    await reconcile(make(), { [REBUILD_REQUEST_ANNOTATION]: N2 })
    const registrar = make()
    cache.set(HOST, hostWith({ [REBUILD_REQUEST_ANNOTATION]: N1 }))
    await reconcile(registrar)
    expect(api.rebuilds.find(r => r.nonce === N1)?.status).toBe('superseded')
    expect(registrar.snapshot(HOST)).toMatchObject({ latestOpen: true })
    const before = api.gets()
    await reconcile(registrar)
    await reconcile(registrar)
    expect(api.gets()).toBe(before + 2)
    api.finish(N2, 'completed', null)
    await reconcile(registrar)
    await reconcile(registrar)
    expect(registrar.snapshot(HOST)).toMatchObject({ latestOpen: false })
  })

  it('U-C7-9 / H37: after a restart, a Host whose request annotation was removed is still read once and followed', async () => {
    const { api, cache, make, reconcile } = setup()
    await reconcile(make(), { [REBUILD_REQUEST_ANNOTATION]: N1 })
    // The request is gone; a result of an older rebuild is still on the Host.
    cache.set(HOST, hostWith({ [REBUILD_RESULT_ANNOTATION]: `${N2}:completed:3:-` }))
    const restarted = make()
    await reconcile(restarted)
    expect(api.gets()).toBe(1)
    expect(restarted.snapshot(HOST)).toMatchObject({ bootstrapped: true, latestOpen: true })
    await reconcile(restarted)
    expect(api.gets()).toBe(2)
  })

  it('U-C7-9 (malformed): a corrupt request annotation is ignored but the Host is still read at boot', async () => {
    const { api, make, reconcile } = setup()
    await reconcile(make(), { [REBUILD_REQUEST_ANNOTATION]: N1 })
    const restarted = make()
    await reconcile(restarted, { [REBUILD_REQUEST_ANNOTATION]: 'NOT A NONCE' })
    expect(api.posts()).toEqual([N1])
    expect(api.gets()).toBe(1)
    expect(restarted.snapshot(HOST)).toMatchObject({ latestOpen: true })
  })

  it('a boot read that finds no rebuild for the Host closes the follow-up', async () => {
    const { api, make, reconcile } = setup()
    const registrar = make()
    // A result annotation left by a rebuild control-api no longer has.
    await reconcile(registrar, { [REBUILD_RESULT_ANNOTATION]: `${N1}:completed:3:-` })
    expect(api.calls.map(c => c.method)).toEqual(['GET'])
    expect(registrar.snapshot(HOST)).toMatchObject({ bootstrapped: true, latestOpen: false })
    await reconcile(registrar)
    await reconcile(registrar)
    expect(api.calls).toHaveLength(1)
  })

  it('H40: without either annotation there is no read at all', async () => {
    const { api, make, reconcile } = setup()
    const registrar = make()
    await reconcile(registrar, {})
    expect(api.calls).toEqual([])
    // Control: the same registrar does call control-api once an annotation shows up.
    await reconcile(registrar, { [REBUILD_REQUEST_ANNOTATION]: N1 })
    expect(api.posts()).toEqual([N1])
  })

  it('U-C7-10: a terminal read keeps reading while the cached result is still an older value', async () => {
    const { api, make, reconcile } = setup()
    api.writeResult = false
    const registrar = make()
    await reconcile(registrar, { [REBUILD_REQUEST_ANNOTATION]: N1 })
    api.finish(N1, 'completed', null)
    await reconcile(registrar)
    await reconcile(registrar)
    expect(registrar.snapshot(HOST)).toMatchObject({ latestOpen: true })
    expect(api.gets()).toBe(2)
    // The write lands; the next read sees it in the cache and stops.
    api.writeResult = true
    await reconcile(registrar)
    expect(registrar.snapshot(HOST)).toMatchObject({ latestOpen: false })
    await reconcile(registrar)
    expect(api.gets()).toBe(3)
  })

  it('a failed call changes nothing and the next reconcile retries it', async () => {
    const { api, make, reconcile } = setup()
    const registrar = make()
    api.failNext = 1
    await reconcile(registrar, { [REBUILD_REQUEST_ANNOTATION]: N1 })
    expect(registrar.snapshot(HOST)).toMatchObject({ posted: [], latestOpen: false })
    await reconcile(registrar)
    expect(api.posts()).toEqual([N1, N1])
    expect(registrar.snapshot(HOST)).toMatchObject({ posted: [N1], latestOpen: true })
  })

  it('a registration whose answer was lost is followed until the result lands, even when the retry finds it terminal', async () => {
    const { api, cache, make, reconcile } = setup()
    const registrar = make()
    // An earlier rebuild, followed to its end: the boot read is spent.
    await reconcile(registrar, { [REBUILD_REQUEST_ANNOTATION]: N1 })
    api.finish(N1, 'completed', null)
    await reconcile(registrar)
    expect(registrar.snapshot(HOST)).toMatchObject({ bootstrapped: true, latestOpen: false })

    api.loseNextAnswer = 1
    await reconcile(registrar, {
      ...cache.get(HOST)!.annotations,
      [REBUILD_REQUEST_ANNOTATION]: N2,
    })
    expect(api.rebuilds.map(r => r.nonce)).toEqual([N1, N2])
    // The rebuild ends before the resync retries, and its result write fails.
    api.writeResult = false
    api.finish(N2, 'completed', null)
    await reconcile(registrar)
    expect(api.posts()).toEqual([N1, N2, N2])
    // From here the result writes land: only a read can put it on the Host.
    api.writeResult = true
    await reconcile(registrar)
    await reconcile(registrar)

    expect(cache.get(HOST)?.annotations?.[REBUILD_RESULT_ANNOTATION]).toBe(`${N2}:completed:3:-`)
    expect(registrar.snapshot(HOST)).toMatchObject({ latestOpen: false })
  })

  it('U-C7-6: observe returns at once while control-api hangs; reconciles meanwhile only mark the Host dirty', async () => {
    const { api, cache, make } = setup()
    api.hold = new Promise<void>(() => undefined)
    const registrar = make()
    cache.set(HOST, hostWith({ [REBUILD_REQUEST_ANNOTATION]: N1 }))
    const before = Date.now()
    for (let i = 0; i < 3; i += 1) registrar.observe(cache.get(HOST)!)
    expect(Date.now() - before).toBeLessThan(1_000)
    expect(api.calls).toHaveLength(1)
    expect(registrar.snapshot(HOST)).toMatchObject({ inFlight: true, dirty: true })
  })
})
