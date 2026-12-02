import express from 'express'
import jwt from 'jsonwebtoken'
import type { Pool, PoolClient } from 'pg'
import request from 'supertest'
import {
  type CatalogEventV1,
  type CatalogRowV1,
  type CatalogSessionInput,
  REBUILD_RESULT_ANNOTATION,
  parseIngestResponse,
  serializeCatalogRow,
  serializeRebuildPhase,
} from '@clerum/session-catalog-contract'
import { config } from '../../src/config.js'
import { correlationIdMiddleware } from '../../src/middleware/correlationId.js'
import { createAuthSessionCatalogRebuildsRoutes } from '../../src/routes/auth/mcp-host/sessionCatalogRebuilds.routes.js'
import { createMcpHostSessionCatalogRoutes } from '../../src/routes/mcp-host/sessionCatalog.routes.js'
import { createMcpHostSessionCatalogRebuildRoutes } from '../../src/routes/mcp-host/sessionCatalogRebuild.routes.js'
import type { HostWakeActionResult } from '../../src/services/hostWakeAction.js'
import type {
  SessionCatalogRebuildDeps,
  SessionCatalogRebuildGateway,
} from '../../src/services/sessionCatalog/rebuildService.js'
import type { SessionCatalogTitleCryptoConfig } from '../../src/services/sessionCatalog/titleCrypto.js'
import { EVENTS_PATH, TEST_TITLE_KEY, hostToken } from './sessionCatalogRealPostgres.js'

export const REBUILD_PATH = '/mcp-host/session-catalog/rebuild'
export const HCC_REBUILDS_PATH = '/auth/session-catalog/rebuilds'

export function internalControlToken(iss: 'hcc' | 'wrc' = 'hcc'): string {
  const secret =
    iss === 'hcc' ? config.internalControlJwtHccHmacSecret : config.internalControlJwtWrcHmacSecret
  return jwt.sign({ iss, aud: 'control-api', sub: `${iss}-provisioner` }, secret, {
    algorithm: 'HS256',
    expiresIn: 60,
    jwtid: `${iss}-${Math.random().toString(36).slice(2)}`,
  })
}

/**
 * The Kubernetes boundary of the rebuild: records every result annotation
 * merge patch, in order. `failPatches` makes the next patches throw.
 */
export class RecordingGateway implements SessionCatalogRebuildGateway {
  readonly patches: Array<{ hostRef: string; value: string }> = []
  failPatches = 0

  async getResource(): Promise<never> {
    throw new Error('the rebuild tests inject the wake; getResource is not expected')
  }

  async patchAnnotationMonotonic(): Promise<never> {
    throw new Error('the rebuild tests inject the wake; patchAnnotationMonotonic is not expected')
  }

  async patchResourceAnnotations(
    plural: string,
    name: string,
    annotations: Record<string, string>
  ): Promise<unknown> {
    if (plural !== 'hosts') throw new Error(`unexpected plural ${plural}`)
    if (this.failPatches > 0) {
      this.failPatches -= 1
      throw new Error('apiserver unavailable')
    }
    const value = annotations[REBUILD_RESULT_ANNOTATION]
    if (value === undefined) throw new Error('unexpected annotation key')
    this.patches.push({ hostRef: name, value })
    return {}
  }

  values(hostRef: string): string[] {
    return this.patches.filter(p => p.hostRef === hostRef).map(p => p.value)
  }

  last(hostRef: string): string | undefined {
    return this.values(hostRef).at(-1)
  }
}

/** Records every executeHostWake call; `next` decides each answer. */
export class RecordingWake {
  readonly calls: string[] = []
  next: (hostRef: string) => Promise<HostWakeActionResult> = async () => ({
    kind: 'active',
    wakeGeneration: null,
  })

  readonly wake = async (hostRef: string): Promise<HostWakeActionResult> => {
    this.calls.push(hostRef)
    return this.next(hostRef)
  }

  count(hostRef: string): number {
    return this.calls.filter(h => h === hostRef).length
  }
}

export type RebuildHarnessOptions = {
  pool: Pool
  titleCrypto?: SessionCatalogTitleCryptoConfig
  timeoutMs?: number
  maxPagesPerRebuild?: number
}

/**
 * The ingest, the Host rebuild routes and the HCC routes on one app over the
 * real database, with the Kubernetes gateway and the wake at the boundary.
 */
export class RebuildHarness {
  readonly gateway = new RecordingGateway()
  readonly wake = new RecordingWake()
  readonly deps: SessionCatalogRebuildDeps
  readonly app: express.Express

  constructor(options: RebuildHarnessOptions) {
    this.deps = {
      pool: options.pool,
      titleCrypto: options.titleCrypto ?? TEST_TITLE_KEY,
      gateway: this.gateway,
      wake: this.wake.wake,
      timeoutMs: options.timeoutMs,
      maxPagesPerRebuild: options.maxPagesPerRebuild,
    }
    const app = express()
    app.use(correlationIdMiddleware)
    // As in app.ts: the HCC routes use the app-wide parser, the /mcp-host
    // routes parse their own capped body.
    app.use('/auth', express.json())
    app.use(
      createMcpHostSessionCatalogRoutes({ pool: options.pool, titleCrypto: this.deps.titleCrypto })
    )
    app.use(createMcpHostSessionCatalogRebuildRoutes(this.deps))
    app.use(createAuthSessionCatalogRebuildsRoutes(this.deps))
    this.app = app
  }

  register(hostRef: string, nonce: string, token = internalControlToken()): request.Test {
    return request(this.app)
      .post(HCC_REBUILDS_PATH)
      .set('Authorization', `Bearer ${token}`)
      .send({ hostRef, nonce })
  }

  status(hostRef: string, token = internalControlToken()): request.Test {
    return request(this.app)
      .get(HCC_REBUILDS_PATH)
      .query({ hostRef })
      .set('Authorization', `Bearer ${token}`)
  }

  poll(hostRef: string): request.Test {
    return request(this.app)
      .get(REBUILD_PATH)
      .set('Authorization', `Bearer ${hostToken(hostRef)}`)
  }

  phase(hostRef: string, body: unknown, token = hostToken(hostRef)): request.Test {
    return request(this.app)
      .post(REBUILD_PATH)
      .set('Authorization', `Bearer ${token}`)
      .send(body as object)
  }

  start(hostRef: string, nonce: string, hostEpoch: string, snapshotVersion: number): request.Test {
    return this.phase(
      hostRef,
      serializeRebuildPhase({ phase: 'start', nonce, hostEpoch, snapshotVersion })
    )
  }

  rows(
    hostRef: string,
    nonce: string,
    attempt: number,
    pageSeq: number,
    rows: CatalogRowV1[]
  ): request.Test {
    return this.phase(
      hostRef,
      serializeRebuildPhase({ phase: 'rows', nonce, attempt, pageSeq, rows })
    )
  }

  end(hostRef: string, nonce: string, attempt: number, pageCount: number): request.Test {
    return this.phase(hostRef, serializeRebuildPhase({ phase: 'end', nonce, attempt, pageCount }))
  }

  async ingest(hostRef: string, hostEpoch: string, events: CatalogEventV1[]) {
    const res = await request(this.app)
      .post(EVENTS_PATH)
      .set('Authorization', `Bearer ${hostToken(hostRef)}`)
      .send({ hostEpoch, events })
    if (res.status !== 200) return { status: res.status, body: res.body }
    const parsed = parseIngestResponse(res.body)
    if (!parsed.ok) throw new Error(`not an ingest response: ${JSON.stringify(res.body)}`)
    return { status: 200, body: res.body, lastAppliedVersion: parsed.lastAppliedVersion }
  }
}

/** A snapshot row as the Host rebuilder produces it (C13 producer). */
export function snapshotRow(session: CatalogSessionInput, version: number): CatalogRowV1 {
  return serializeCatalogRow(session, version)
}

/**
 * A pool whose next checked-out client pauses before its first statement
 * matching `matches`, until `release` is called. Pool-level `query` goes to
 * the base pool untouched. BEGIN has already run by then, so
 * the paused transaction keeps its earlier start time (and now()).
 */
export function pausingPool(base: Pool, matches: (text: string) => boolean) {
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  let reached!: () => void
  const paused = new Promise<void>(resolve => {
    reached = resolve
  })
  let armed = true
  const pool = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'query') return target.query.bind(target)
      if (prop !== 'connect') return Reflect.get(target, prop, receiver)
      return async () => {
        const client = (await target.connect()) as PoolClient
        const original = client.query.bind(client)
        const patched = client as unknown as { query: unknown; release: unknown }
        patched.query = async (text: unknown, values?: unknown) => {
          if (armed && typeof text === 'string' && matches(text)) {
            armed = false
            reached()
            await gate
          }
          return original(text as string, values as unknown[])
        }
        const originalRelease = client.release.bind(client)
        patched.release = (err?: Error | boolean) => {
          delete patched.query
          patched.release = originalRelease
          return originalRelease(err)
        }
        return client
      }
    },
  })
  return { pool, paused, release: () => release() }
}
