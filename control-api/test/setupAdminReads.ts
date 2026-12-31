import { expect } from 'vitest'
import express from 'express'
import { AsyncLocalStorage } from 'node:async_hooks'
import { subscribe } from 'node:diagnostics_channel'
import type { ClientRequest } from 'node:http'
import pg from 'pg'

/**
 * Fails the test run for two mistakes of a route that no answer shows.
 *
 * A GET route of an administrator changes nothing, unless `adminRoute` declares
 * something else; neither does any route that declares `read`. One that writes to
 * the database, or calls something outside with a write method, is reported: a
 * write has to be declared, so that it is checked.
 *
 * While writeAsAdmin has its transaction open, the route writes on no other
 * connection. Such a write is not undone with the transaction, and the
 * administrator may be demoted before it. It happens when `run` does not pass on
 * the `db` that it gets.
 *
 * Only in suites on a real PostgreSQL. The others replace the database and the
 * calls outside with fakes, which nothing here can see.
 */

type Routed = {
  route: string
  reads: boolean
  reported: boolean
  /** The connections whose open transaction has locked a user. */
  locked: Set<unknown>
  /** Those of them that have then compared the proof of the administrator. */
  writing: Set<unknown>
}
type Route = {
  path: unknown
  /** `method` is undefined for a handler of every method, as from `all`. */
  stack: { handle: { adminEffect?: string }; method?: string }[]
  dispatch: (req: express.Request, ...rest: unknown[]) => void
}

const currentRoute = new AsyncLocalStorage<Routed>()

/** /admin/auth is for people who have no session yet. */
const ADMINISTRATORS = /^(\/api\/v1)?\/(admin\/(?!auth\/)|gfs\/)/

function report(routed: Routed, mistake: string): void {
  if (routed.reported) return
  routed.reported = true
  const error = new Error(`${routed.route} ${mistake}`)
  // The route may handle its errors. Outside of every handler this one ends the
  // test run as failed.
  process.nextTick(() => {
    throw error
  })
}

function changes(what: string): void {
  const routed = currentRoute.getStore()
  if (routed?.reads) report(routed, `only reads, but it did this: ${what}`)
}

function watchRoutes(): void {
  const route = (express as unknown as { Route: { prototype: Route } }).Route.prototype
  const { dispatch } = route
  route.dispatch = function (req, ...rest) {
    const declared = this.stack.find(
      ({ handle, method }) =>
        handle.adminEffect && (method === undefined || method === req.method.toLowerCase())
    )?.handle.adminEffect
    const reads = declared
      ? declared === 'read'
      : req.method === 'GET' && ADMINISTRATORS.test(`${req.baseUrl}${req.path}`)
    const route = `${req.method} ${req.baseUrl}${String(this.path)}`
    const routed = { route, reads, reported: false, locked: new Set(), writing: new Set() }
    currentRoute.run(routed, () => dispatch.call(this, req, ...rest))
  }
}

const COMMENTS_AND_TEXTS = /\/\*[\s\S]*?\*\/|--[^\n]*|'(?:[^']|'')*'/g
const WRITE =
  /\b(insert\s+into|delete\s+from|truncate|merge\s+into|update\s+(only\s+)?[\w."]+(\s+(as\s+)?\w+)?\s+set)\b/i
/** The limits of requests count in the database, for a read as well. */
const COUNTS_REQUESTS = /\binto\s+rate_limit_buckets\b/i

/** How the transaction of writeAsAdmin begins: lockPrincipals, then assertCurrentAdmin. */
const LOCKS_A_USER = /\bpg_advisory_xact_lock_shared\b/
const COMPARES_THE_PROOF = /\badmin_authority_generation\b[\s\S]*\bcontrol_admin_revoked_tokens\b/
const ENDS_THE_TRANSACTION = /^\s*(commit|rollback(?!\s+to\b))\b/i

/** Follows the transactions of a route, and reports a write beside that of writeAsAdmin. */
function follow(connection: unknown, sql: string, writes: boolean): void {
  const routed = currentRoute.getStore()
  if (!routed) return
  const { locked, writing } = routed
  if (LOCKS_A_USER.test(sql)) locked.add(connection)
  if (COMPARES_THE_PROOF.test(sql) && locked.has(connection)) writing.add(connection)
  if (ENDS_THE_TRANSACTION.test(sql)) {
    locked.delete(connection)
    writing.delete(connection)
  }
  if (writes && writing.size > 0 && !writing.has(connection)) {
    report(routed, `writes outside of the transaction of its administrator: ${sql}`)
  }
}

function watchDatabase(): void {
  const client = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }
  const { query } = client
  client.query = function (statement, ...rest) {
    const { text = statement } = (statement ?? {}) as { text?: unknown }
    const sql = String(text).replace(COMMENTS_AND_TEXTS, "''")
    const writes = WRITE.test(sql) && !COUNTS_REQUESTS.test(sql)
    if (writes) changes(String(text))
    follow(this, sql, writes)
    return query.call(this, statement, ...rest)
  }

  // A pool hands a connection to whoever waits for it while another request
  // returns it. The one who waits stays in its own request.
  const pool = pg.Pool.prototype as unknown as { connect: (callback?: () => void) => unknown }
  const { connect } = pool
  pool.connect = function (callback) {
    return connect.call(this, callback && AsyncLocalStorage.bind(callback))
  }
}

function watchCalls(): void {
  const called = (method: string, target: string) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) changes(`${method} ${target}`)
  }
  // fetch
  subscribe('undici:request:create', message => {
    const { request } = message as { request: { method: string; origin: string; path: string } }
    called(request.method, `${new URL(String(request.origin)).host}${request.path}`)
  })
  // node:http and node:https, which the client of Kubernetes uses
  subscribe('http.client.request.start', message => {
    const { request } = message as { request: ClientRequest }
    called(request.method, `${String(request.getHeader('host'))}${request.path}`)
  })
}

if (/realPostgres/.test(expect.getState().testPath ?? '')) {
  watchRoutes()
  watchDatabase()
  watchCalls()
}
