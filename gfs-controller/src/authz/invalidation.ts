/**
 * Postgres LISTEN/NOTIFY fan-out that invalidates gfsc decision caches the
 * instant a grant or share is written (spec community.md Governance controls
 * "Immediate revocation": "a short-TTL decision cache is invalidated immediately
 * on any grant/share write — revocation is immediate, not TTL-bound").
 *
 * gfsc readers each hold a dedicated LISTEN connection. A grant/share write
 * emits NOTIFY on the shared channel; every reader flushes its cache, so the
 * next op re-checks the store and sees the new state.
 *
 * Fail-closed: if a reader's LISTEN connection errors or closes it can no longer
 * hear revocations, so it puts its cache into BYPASS — serving nothing until a
 * healthy re-LISTEN. A reader that cannot hear invalidations must never serve a
 * cached allow. (Acceptance: "fan-out failure never extends access".)
 */

import { Client } from 'pg'
import type { DecisionCache } from './cache.js'

export const GFS_INVALIDATE_CHANNEL = 'gfs_perm_invalidate'

/** Postgres channel identifiers are not parameterizable; only safe identifiers. */
const SAFE_CHANNEL = /^[a-z_][a-z0-9_]*$/

export interface PgNotification {
  channel: string
  payload?: string
}

/** The subset of a dedicated pg Client used for LISTEN. */
export interface ListenClient {
  connect(): Promise<void>
  query(sql: string, values?: unknown[]): Promise<unknown>
  on(event: 'notification', listener: (msg: PgNotification) => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  on(event: 'end', listener: () => void): unknown
}

export interface InvalidationListenerOptions {
  client: ListenClient
  cache: Pick<DecisionCache, 'flushAll' | 'setBypassed'>
  channel?: string
  /**
   * Invoked once, after the cache enters fail-closed bypass (e.g. to schedule
   * reconnect), with the error if there is one.
   */
  onDegraded?: (err?: unknown) => void
}

function assertSafeChannel(channel: string): void {
  if (!SAFE_CHANNEL.test(channel)) {
    throw new Error(`invalid LISTEN/NOTIFY channel: ${JSON.stringify(channel)}`)
  }
}

/**
 * One connection's LISTEN. It ends once, with its first failure or with stop().
 * After that its events change nothing, and start() can only reject.
 */
export class InvalidationListener {
  private readonly channel: string
  private over = false

  constructor(private readonly opts: InvalidationListenerOptions) {
    this.channel = opts.channel ?? GFS_INVALIDATE_CHANNEL
    assertSafeChannel(this.channel)
  }

  /**
   * Connect the dedicated client, LISTEN, and wire handlers. On a NOTIFY for our
   * channel the cache is flushed (immediate revocation); on any connection error
   * or close, and when this rejects, the cache is in fail-closed bypass.
   */
  async start(): Promise<void> {
    const { client, cache } = this.opts
    client.on('notification', (msg) => {
      if (!this.over && msg.channel === this.channel) cache.flushAll()
    })
    client.on('error', err => this.degrade(err))
    client.on('end', () => this.degrade())
    try {
      await client.connect()
      await client.query(`LISTEN ${this.channel}`)
      // The connection can be lost before the answer to LISTEN is seen here.
      if (this.over) throw new Error('the connection was lost during LISTEN')
    } catch (err) {
      this.degrade(err)
      throw err
    }
    // A fresh LISTEN may have missed notifications during connect — flush once
    // and (re)enable caching now that the fan-out is healthy.
    cache.flushAll()
    cache.setBypassed(false)
  }

  /** Ends it without calling onDegraded. */
  stop(): void {
    this.over = true
    this.opts.cache.setBypassed(true)
  }

  // pg reports one lost connection more than once: a rejected connect or query,
  // 'error', and always 'end', also after our own end().
  private degrade(err?: unknown): void {
    if (this.over) return
    this.stop()
    this.opts.onDegraded?.(err)
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Adapt a pg Client to the narrow ListenClient surface. The only real
 * impedance is `connect()`: @types/pg resolves it to the client, while the
 * LISTEN contract wants `Promise<void>` — so it is awaited and discarded.
 */
function asListenClient(client: Client): ListenClient {
  return {
    connect: async () => {
      await client.connect()
    },
    query: (sql, values) => client.query(sql, values),
    on: (event: 'notification' | 'error' | 'end', listener: (arg: never) => void) =>
      (client.on as (e: string, l: (arg: never) => void) => Client)(event, listener),
  }
}

/**
 * Wire the Postgres LISTEN/NOTIFY invalidation fan-out with a bounded
 * reconnect. The cache starts in BYPASS, enters it again the instant the LISTEN
 * connection is unhealthy (InvalidationListener.degrade) and is enabled only
 * after a healthy LISTEN — so a reader that cannot hear revocations serves nothing.
 * A dropped connection reconnects after a delay rather than disabling caching
 * forever, and each failed client leads to exactly one new attempt.
 */
export function startInvalidation(
  pgConnectionString: string,
  cache: DecisionCache
): { stop: () => Promise<void> } {
  const RECONNECT_MS = 2000
  let current: { client: Client; listener: InvalidationListener } | undefined
  let timer: NodeJS.Timeout | undefined
  let stopped = false
  cache.setBypassed(true)

  const connect = async (): Promise<void> => {
    const client = new Client({ connectionString: pgConnectionString })
    let healthy = false
    const listener = new InvalidationListener({
      client: asListenClient(client),
      cache,
      onDegraded: cause => {
        // A failed start is logged below.
        if (healthy) {
          console.error(
            `[gfsc] invalidation LISTEN lost (cache bypassed), reconnecting: ${errMsg(cause ?? 'the connection ended')}`
          )
        }
        client.end().catch(err => console.error(`[gfsc] listen client close error: ${errMsg(err)}`))
        timer = setTimeout(() => void connect(), RECONNECT_MS)
        timer.unref()
      },
    })
    current = { client, listener }
    try {
      await listener.start()
      healthy = true
      console.log('[gfsc] permission-invalidation LISTEN active (decision cache enabled)')
    } catch (err) {
      // stop() ended this attempt itself, and nothing is retried after it.
      if (stopped) return
      console.error(
        `[gfsc] invalidation LISTEN failed (cache stays bypassed), retrying: ${errMsg(err)}`
      )
    }
  }

  void connect()
  return {
    stop: async () => {
      stopped = true
      clearTimeout(timer)
      current?.listener.stop()
      await current?.client.end().catch(() => undefined)
    },
  }
}

/**
 * Emit an invalidation NOTIFY. Called by the writer (control-api) — or a DB
 * trigger on gfs_grants/gfs_shares — after a grant/share mutation commits, so
 * every reader flushes immediately.
 */
export async function emitInvalidation(
  client: Pick<ListenClient, 'query'>,
  channel: string = GFS_INVALIDATE_CHANNEL,
  payload?: string
): Promise<void> {
  assertSafeChannel(channel)
  if (payload === undefined) {
    await client.query(`NOTIFY ${channel}`)
  } else {
    await client.query(`SELECT pg_notify($1, $2)`, [channel, payload])
  }
}
