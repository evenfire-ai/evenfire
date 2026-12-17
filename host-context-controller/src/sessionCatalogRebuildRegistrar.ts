/**
 * Session catalog rebuild registrar — HCC's side of a catalog rebuild.
 *
 * An operator asks for a rebuild by annotating the Host with
 * `clerum.io/session-catalog-rebuild=<nonce>`. HCC only registers that nonce in
 * control-api and keeps reading the Host's latest rebuild while it is open:
 * control-api owns the rest (it wakes the Host through the single wake path
 * with its generation, times the rebuild out lazily on these reads, and writes
 * the `clerum.io/session-catalog-rebuild-result` annotation). HCC never wakes
 * a Host nor writes the result.
 *
 * Every call runs off the per-Host reconcile chain, bounded by a timeout, with
 * errors logged and retried by the next reconcile: a slow control-api (an
 * `--all` rebuild of the fleet) must never delay a wake of the same Host.
 *
 * Per Host there is at most one call in flight. A reconcile that arrives while
 * one is in flight only marks the Host dirty, and one more pass runs with the
 * newest annotations when the call ends, so the same nonce is never posted
 * twice in parallel and an older answer never overwrites a newer one.
 *
 * Reading stops only when control-api says the latest rebuild is terminal AND
 * the Host in the informer cache already carries that result: when the result
 * write failed, each terminal read rewrites it, so the reads go on until it
 * lands. After an HCC restart the first reconcile of a Host carrying either
 * annotation reads once, so an open rebuild whose request annotation was
 * removed is still read and timed out.
 */
import {
  REBUILD_REQUEST_ANNOTATION,
  REBUILD_RESULT_ANNOTATION,
  REBUILD_TERMINAL_STATUSES,
  type RebuildStatus,
  isValidNonce,
  parseRebuildRegisterResponse,
  parseRebuildResultAnnotation,
  parseRebuildStatusResponse,
  parseUnknownNonceError,
} from '@clerum/session-catalog-contract'
import { hccLogger } from './logger'
import type { HostCRD } from './types'

const log = hccLogger.child({ module: 'session-catalog-rebuild' })

export const SESSION_CATALOG_REBUILDS_PATH = '/api/v1/auth/session-catalog/rebuilds'
const DEFAULT_TIMEOUT_MS = 5_000
// Nonces posted per Host. A request annotation that goes back to an older
// nonce (GitOps) is posted once and then remembered, not posted on every flip.
const POSTED_NONCES_PER_HOST = 16
const MALFORMED_LOG_PREVIEW = 80

export interface SessionCatalogRebuildObserver {
  /** Never awaits and never throws: the work runs off the reconcile chain. */
  observe(host: HostCRD): void
  forget(name: string): void
}

export interface SessionCatalogRebuildRegistrarOptions {
  controlApiBaseUrl: string
  /** Signs an HCC InternalControl JWT (iss=hcc). */
  signToken: () => string
  /** The informer cache: the Host as HCC sees it now. */
  getCachedHost: (name: string) => HostCRD | undefined
  fetchFn?: typeof fetch
  timeoutMs?: number
}

interface HostEntry {
  /** Nonces control-api acknowledged for this Host, oldest first. */
  posted: string[]
  /** The latest rebuild of the Host (not the annotation's) is still to be followed. */
  latestOpen: boolean
  inFlight: boolean
  dirty: boolean
  /** Read once since this process started. */
  bootstrapped: boolean
  /** The newest Host this registrar was handed. */
  host: HostCRD
}

export class SessionCatalogRebuildRegistrar implements SessionCatalogRebuildObserver {
  private readonly url: string
  private readonly signToken: () => string
  private readonly getCachedHost: (name: string) => HostCRD | undefined
  private readonly fetchFn: typeof fetch
  private readonly timeoutMs: number
  private readonly entries = new Map<string, HostEntry>()
  private readonly malformedLogged = new Map<string, string>()

  constructor(options: SessionCatalogRebuildRegistrarOptions) {
    if (!options.controlApiBaseUrl.trim()) {
      throw new Error('[SessionCatalogRebuildRegistrar] controlApiBaseUrl must be non-empty')
    }
    this.url = `${options.controlApiBaseUrl.replace(/\/+$/, '')}${SESSION_CATALOG_REBUILDS_PATH}`
    this.signToken = options.signToken
    this.getCachedHost = options.getCachedHost
    this.fetchFn = options.fetchFn ?? fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  observe(host: HostCRD): void {
    let entry = this.entries.get(host.name)
    if (!entry) {
      if (!this.hasAnyAnnotation(host)) return
      entry = {
        posted: [],
        latestOpen: false,
        inFlight: false,
        dirty: false,
        bootstrapped: false,
        host,
      }
      this.entries.set(host.name, entry)
    }
    entry.host = host
    if (entry.inFlight) {
      entry.dirty = true
      return
    }
    entry.inFlight = true
    void this.drive(host.name, entry)
  }

  forget(name: string): void {
    this.entries.delete(name)
    this.malformedLogged.delete(name)
  }

  /** Test seam: the entry of a Host, or undefined. */
  snapshot(name: string): Readonly<Omit<HostEntry, 'host'>> | undefined {
    const entry = this.entries.get(name)
    if (!entry) return undefined
    const { host: _host, ...rest } = entry
    return { ...rest, posted: [...rest.posted] }
  }

  /** Resolves when no call is in flight for the Host (tests). */
  async idle(name: string): Promise<void> {
    for (let i = 0; i < 10_000; i += 1) {
      const entry = this.entries.get(name)
      if (!entry || !entry.inFlight) return
      await new Promise(resolve => setImmediate(resolve))
    }
    throw new Error(`session catalog rebuild registrar for ${name} did not settle`)
  }

  private async drive(name: string, entry: HostEntry): Promise<void> {
    try {
      do {
        entry.dirty = false
        await this.pass(name, entry)
      } while (entry.dirty && this.entries.get(name) === entry)
    } catch (error) {
      log.warn('[SessionCatalogRebuildRegistrar] pass failed; the next reconcile retries', {
        host: name,
        error,
      })
    } finally {
      entry.inFlight = false
    }
  }

  /** At most one HTTP call: register a new nonce, or read the latest rebuild. */
  private async pass(name: string, entry: HostEntry): Promise<void> {
    const host = entry.host
    const request = host.annotations?.[REBUILD_REQUEST_ANNOTATION]
    const nonce = this.validNonce(name, request)
    if (nonce !== null && !entry.posted.includes(nonce)) {
      await this.register(name, entry, nonce)
      return
    }
    if (entry.latestOpen || (!entry.bootstrapped && this.hasAnyAnnotation(host))) {
      await this.read(name, entry)
    }
  }

  private async register(name: string, entry: HostEntry, nonce: string): Promise<void> {
    const response = await this.call('POST', name, { hostRef: name, nonce })
    if (!response) return
    if (response.status !== 200 && response.status !== 201) {
      log.warn(
        '[SessionCatalogRebuildRegistrar] rebuild registration refused; retrying on resync',
        {
          host: name,
          nonce,
          status: response.status,
        }
      )
      return
    }
    const parsed = parseRebuildRegisterResponse(response.body)
    if (!parsed.ok) {
      log.warn('[SessionCatalogRebuildRegistrar] invalid registration answer; retrying on resync', {
        host: name,
        nonce,
        reason: parsed.reason,
      })
      return
    }
    entry.posted.push(nonce)
    if (entry.posted.length > POSTED_NONCES_PER_HOST) entry.posted.shift()
    // A registration can only open the follow-up: closing it needs a terminal
    // read and the result already in the cache. A terminal latest still opens
    // it while its result is missing: when the first answer was lost, this retry
    // may find the rebuild already ended with a failed result write, and only
    // a read rewrites that result.
    if (!isTerminal(parsed.latest.status) || !this.resultCached(name, entry, parsed.latest)) {
      entry.latestOpen = true
    }
    log.info('[SessionCatalogRebuildRegistrar] rebuild registered', {
      host: name,
      nonce,
      status: parsed.status,
      latestNonce: parsed.latest.nonce,
      latestStatus: parsed.latest.status,
    })
  }

  private async read(name: string, entry: HostEntry): Promise<void> {
    const response = await this.call('GET', name)
    if (!response) return
    if (response.status === 404 && parseUnknownNonceError(response.body).ok) {
      // control-api has no rebuild for this Host.
      entry.bootstrapped = true
      entry.latestOpen = false
      return
    }
    if (response.status !== 200) {
      log.warn('[SessionCatalogRebuildRegistrar] rebuild status read failed; retrying on resync', {
        host: name,
        status: response.status,
      })
      return
    }
    const parsed = parseRebuildStatusResponse(response.body)
    if (!parsed.ok) {
      log.warn('[SessionCatalogRebuildRegistrar] invalid rebuild status; retrying on resync', {
        host: name,
        reason: parsed.reason,
      })
      return
    }
    entry.bootstrapped = true
    entry.latestOpen = !isTerminal(parsed.status) || !this.resultCached(name, entry, parsed)
  }

  /** The Host in the informer cache already carries `<nonce>:<status>:…`. */
  private resultCached(
    name: string,
    entry: HostEntry,
    latest: { nonce: string; status: RebuildStatus }
  ): boolean {
    const host = this.getCachedHost(name) ?? entry.host
    const result = parseRebuildResultAnnotation(host.annotations?.[REBUILD_RESULT_ANNOTATION])
    return result.ok && result.nonce === latest.nonce && result.status === latest.status
  }

  private async call(
    method: 'GET' | 'POST',
    name: string,
    body?: { hostRef: string; nonce: string }
  ): Promise<{ status: number; body: unknown } | null> {
    try {
      const url = method === 'GET' ? `${this.url}?hostRef=${encodeURIComponent(name)}` : this.url
      const response = await this.fetchFn(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.signToken()}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      let parsed: unknown
      try {
        parsed = await response.json()
      } catch {
        // An unreadable body fails the parse below and is retried on resync.
        parsed = undefined
      }
      return { status: response.status, body: parsed }
    } catch (error) {
      log.warn('[SessionCatalogRebuildRegistrar] control-api call failed; retrying on resync', {
        host: name,
        method,
        error,
      })
      return null
    }
  }

  private hasAnyAnnotation(host: HostCRD): boolean {
    const annotations = host.annotations ?? {}
    return (
      annotations[REBUILD_REQUEST_ANNOTATION] !== undefined ||
      annotations[REBUILD_RESULT_ANNOTATION] !== undefined
    )
  }

  /** The request nonce, or null; a malformed value is logged once per value. */
  private validNonce(name: string, raw: string | undefined): string | null {
    if (raw === undefined) return null
    // isValidNonce narrows its argument; keep the raw text for the log.
    const text: string = raw
    if (isValidNonce(raw)) {
      this.malformedLogged.delete(name)
      return raw
    }
    if (this.malformedLogged.get(name) !== text) {
      this.malformedLogged.set(name, text)
      log.error(
        `[SessionCatalogRebuildRegistrar] Malformed ${REBUILD_REQUEST_ANNOTATION} annotation on Host "${name}"; ignoring it`,
        { host: name, value: JSON.stringify(text.slice(0, MALFORMED_LOG_PREVIEW)) }
      )
    }
    return null
  }
}

function isTerminal(status: RebuildStatus): boolean {
  return (REBUILD_TERMINAL_STATUSES as readonly string[]).includes(status)
}
