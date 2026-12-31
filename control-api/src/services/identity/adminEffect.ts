import type { Request, RequestHandler } from 'express'
import { AsyncLocalStorage } from 'node:async_hooks'
import { config } from '../../config.js'
import {
  type DbTransactionClient,
  HOST_MODEL_WRITE_CARRIER_IDLE_TIMEOUT_MS,
  pool,
} from '../../db.js'
import type { AsyncHandler } from '../../http/asyncHandler.js'
import { rootLogger } from '../../observability/logger.js'
import { adminWriteUncheckedTotal } from '../../observability/metrics.js'
import {
  type AdminEffectMark,
  collectAdminEffectMarks,
  markAdminEffect,
} from './adminEffectMark.js'
import { type CanonicalAdminProof, assertCurrentAdmin, withProtectedAdmin } from './adminProof.js'
import { adminSessionOf, assertOldAccountsOpen } from './adminSession.js'
import { withAdminWriteLimit, withSharedAdminWriteLimit } from './adminWriteLimit.js'
import type { LockRequest } from './principalLocks.js'

/**
 * What a route of an administrator does.
 *
 * - `database`: writes to the database. It uses writeAsAdmin, withProtectedAdmin
 *   or assertProtectedAdmin.
 * - `outside`: calls Kubernetes, the Registry, a provider or anything else that
 *   changes something there. It uses beforeAdminEffect.
 * - `both`: does both, and checks both.
 * - `read`: changes nothing, whatever its method is. A GET route is one unless it
 *   declares something else. In a suite on a real PostgreSQL the run fails when
 *   such a route writes all the same, see test/setupAdminReads.ts.
 */
export type AdminEffect = AdminEffectMark | 'both' | 'read'

const CHECKS: Record<AdminEffect, readonly AdminEffectMark[]> = {
  database: ['database'],
  outside: ['outside'],
  both: ['database', 'outside'],
  read: [],
}

/**
 * The check for a service that calls something outside more than once: it loops,
 * retries, or makes several calls. The service awaits it right before each of
 * them. Work without an administrator, for example a cron, passes none. A route
 * hands it over with withEffectCheck.
 */
export type EffectCheck = () => Promise<void>

/** The declared path: a parameter stands in it by its name, not by its value. */
function routeName(req: Request): string {
  if (req.route) return `${req.method} ${req.baseUrl}${String(req.route.path)}`
  // Of a `use`, Express only keeps the part of the URL that it has matched.
  const path = req.baseUrl.split('/').map(part => {
    const name = Object.keys(req.params).find(key => req.params[key] === decodeURIComponent(part))
    return name ? `:${name}` : part
  })
  return `${req.method} ${path.join('/')}`
}

const inTests = () => process.env.NODE_ENV === 'test'

/**
 * A defect that the request itself does not show: its answer may be out already.
 * Outside of every handler the error ends the test run as failed.
 */
function failTestRun(error: Error): void {
  process.nextTick(() => {
    throw error
  })
}

/** Set while writeAsAdmin runs a write, which holds the locks of a user. */
const openWrite = new AsyncLocalStorage<true>()

/**
 * Who started a request. An administrator who is a member account has a proof. The
 * others have to be named, so that a proof that got lost is not taken for one of
 * them:
 *
 * - `member`: somebody who acts on their own behalf, as in the consent to a
 *   connector. Nothing is checked here, that is up to the route.
 * - `old_account`: an administrator from before the change to member accounts,
 *   refused after it.
 */
export type EffectStarter = CanonicalAdminProof | 'member' | 'old_account'

/**
 * A request without any session has passed no guard for administrators: that is a
 * defect of the route, and it must not be taken for an old account.
 */
function starterOf(req: Request): EffectStarter {
  const session = adminSessionOf(req)
  if (!session) throw new Error(`${routeName(req)} found no session of an administrator to check`)
  return session.proof ?? 'old_account'
}

/**
 * Has to be the last `await` before a call to something outside, and is repeated
 * before each further call. Throws AdminProofStaleError when the administrator is
 * not one any more.
 *
 * Nothing is locked, because a slow call would keep the lock and a connection. A
 * demotion that is committed during the call therefore counts as later than it.
 *
 * A transaction that stays open across the call passes its own client as `db`.
 * Without it the check would wait for a second connection while it holds one. That
 * transaction has to be READ COMMITTED: with a snapshot it would not see the
 * demotion. assertCarrierTransactionAlive stays, and comes before this check.
 * The transaction of writeAsAdmin is none of these: nothing outside is called there.
 */
export async function beforeAdminEffect(req: Request, db?: DbTransactionClient): Promise<void> {
  await beforeEffectWithProof(starterOf(req), db)
}

/**
 * Writes to Kubernetes while a transaction stays open and waits for it.
 *
 * PostgreSQL ends that session after its idle limit, see
 * boundCarrierTransactionIdleTimeout. What it holds would be free, and its commit
 * would fail, while the write may still happen. So the write gives up first, at
 * 80 % of that time, and the limit of the database is only the backstop.
 *
 * `check` asks the database, last of all, and so starts its time again. `write` runs
 * it right before each attempt. Whatever `write` sends until the next check shares
 * the time of that one, because the transaction waits for all of it.
 */
export function writeInWaitingTransaction<T>(
  check: () => Promise<void>,
  write: (beforeKubernetesWrite: () => Promise<void>) => Promise<T>
): Promise<T> {
  return withSharedAdminWriteLimit(
    () => HOST_MODEL_WRITE_CARRIER_IDLE_TIMEOUT_MS * 0.8,
    restart =>
      write(async () => {
        await check()
        restart()
      })
  )
}

const failedChecks = new WeakSet<Error>()

/**
 * Whether a check has thrown this, so that the call which it guards was not made. Other
 * than isAdminRefusal, this also holds when the check could not be done at all, for
 * example because the database did not answer.
 */
export function isFailedCheck(error: unknown): boolean {
  return error instanceof Error && failedChecks.has(error)
}

/**
 * beforeAdminEffect for a request without a session: a provider sends the browser
 * to a callback, and the signed state says who started. A proof from there is never
 * put on `req.adminAuth`, where it would sign somebody in. A state that has no
 * proof and does not name a member is one of an old account.
 */
export async function beforeEffectWithProof(
  startedBy: EffectStarter,
  db?: DbTransactionClient
): Promise<void> {
  if (openWrite.getStore() && inTests()) {
    failTestRun(
      new Error(
        'beforeAdminEffect inside of writeAsAdmin: a call to something outside would hold its locks'
      )
    )
  }
  try {
    if (startedBy === 'old_account') await assertOldAccountsOpen()
    else if (startedBy !== 'member') await assertCurrentAdmin(db ?? pool, startedBy)
  } catch (error) {
    if (error instanceof Error) failedChecks.add(error)
    throw error
  }
  // For everybody, so that a test notices a route that forgets the check.
  markAdminEffect('outside')
}

/**
 * Calls a service that takes the check as its last argument:
 *
 *     withEffectCheck(req, (...check) => gateway.deleteSecret(name, ns, undefined, ...check))
 *
 * For an administrator with a proof only the service checks, right before each of
 * its writes. A service that forgets it leaves no mark, and the route is reported.
 * A service that finds nothing to write does not check either: the route then
 * calls beforeAdminEffect itself. For an old account the check comes first, and
 * the service gets no argument for it.
 */
export async function withEffectCheck<T>(
  req: Request,
  call: (...check: [EffectCheck?]) => Promise<T>
): Promise<T> {
  return withEffectCheckOf(starterOf(req), call)
}

/** withEffectCheck for a request without a session, see beforeEffectWithProof. */
export async function withEffectCheckOf<T>(
  startedBy: EffectStarter,
  call: (...check: [EffectCheck?]) => Promise<T>
): Promise<T> {
  const check = () => beforeEffectWithProof(startedBy)
  if (startedBy !== 'member' && startedBy !== 'old_account') return call(check)
  await check()
  return call()
}

const ONLY_THE_ACTOR: LockRequest = { population: false, userIds: [] }

/**
 * Runs the database write of a route. `run` gets a transaction in which the
 * administrator stays one until it ends. For somebody without a proof it gets
 * nothing, and writes as it did before there were proofs. All that `run` writes
 * goes through the `db` that it gets: on another connection nothing keeps the
 * administrator one, and a suite on a real PostgreSQL fails for it.
 *
 * `locks` names the users that the write changes. For what `run` may do, see
 * assertProtectedAdmin: above all, it calls nothing outside.
 */
export async function writeAsAdmin<T>(
  req: Request,
  run: (db?: DbTransactionClient) => Promise<T>,
  locks?: LockRequest
): Promise<T> {
  return writeWithProof(starterOf(req), run, locks)
}

/** writeAsAdmin for a request without a session, see beforeEffectWithProof. */
export async function writeWithProof<T>(
  startedBy: EffectStarter,
  run: (db?: DbTransactionClient) => Promise<T>,
  locks: LockRequest = ONLY_THE_ACTOR
): Promise<T> {
  const write = (db?: DbTransactionClient) => openWrite.run(true, () => run(db))
  if (startedBy !== 'member' && startedBy !== 'old_account') {
    return withProtectedAdmin(startedBy, locks, write)
  }
  if (startedBy === 'old_account') await assertOldAccountsOpen()
  markAdminEffect('database')
  return write()
}

/**
 * Declares what a route does, and takes the place of asyncHandler. A route that
 * answers with success but has not checked what it declares is a defect: it stops
 * a test run, and in production it is logged and the answer stays as it is.
 */
export function adminRoute(
  effect: AdminEffect,
  handler: AsyncHandler
): RequestHandler & { adminEffect: AdminEffect } {
  const route: RequestHandler = (req, res, next) => {
    const marks = new Set<AdminEffectMark>()
    let settled = false
    let closed = false
    let compared = false
    const compare = () => {
      if (compared) return
      compared = true
      // For a client that is gone, Node may drop an answer before its headers.
      const answered = res.headersSent || res.writableEnded
      if (!answered || res.statusCode < 200 || res.statusCode > 299) return
      const missing = CHECKS[effect].filter(mark => !marks.has(mark))
      if (missing.length > 0) reportMissing(req, effect, res.statusCode, missing)
    }
    const handle = async () => {
      try {
        await handler(req, res, next)
      } catch (error) {
        next(error)
      }
      settled = true
      if (closed) compare()
    }
    res.once('finish', compare)
    // A client that is gone before the answer stops no handler, and there is no
    // `finish`. What the handler has checked is known when it is done.
    res.once('close', () => {
      closed = true
      if (settled) compare()
    })
    // A write of an old account waits without a limit, as it did before.
    const limit = () =>
      adminSessionOf(req)?.proof ? config.adminKubernetesWriteTimeoutMs : undefined
    void withAdminWriteLimit(limit, () => collectAdminEffectMarks(marks, handle))
  }
  return Object.assign(route, { adminEffect: effect })
}

function reportMissing(
  req: Request,
  effect: AdminEffect,
  status: number,
  missing: AdminEffectMark[]
): void {
  const route = routeName(req)
  if (inTests()) {
    failTestRun(
      new Error(
        `${route} declares ${effect} and answered ${status} without its check: ${missing.join(', ')}`
      )
    )
    return
  }
  // An old account has nothing to check in production. Asked only now, because a
  // workflow route looks for its session in the handler. A callback has none, and
  // is reported.
  const session = adminSessionOf(req)
  if (session && !session.proof) return
  adminWriteUncheckedTotal.inc({ effect })
  const log = req.log ?? rootLogger
  log.error(
    { event: 'admin_write_unchecked', route, effect, status, missing },
    'an administrator write succeeded without the check it declares'
  )
}
