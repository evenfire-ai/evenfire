import type { Request } from 'express'
import type { DbTransactionClient } from '../db.js'
import { actingAdmin, adminActorText } from './identity/adminActor.js'
import {
  type EffectCheck,
  type EffectStarter,
  beforeAdminEffect,
  beforeEffectWithProof,
  writeAsAdmin,
  writeWithProof,
} from './identity/adminEffect.js'
import type { CanonicalAdminProof } from './identity/adminProof.js'
import { adminSessionOf } from './identity/adminSession.js'

/**
 * The checks of the administrator who asked for a change of a subscription. The
 * services of Codex and Grok get them with their dependencies, because they call
 * the provider and write to the database several times for one request.
 */
export type SubscriptionAdmin = {
  /** Kept in the state of a sign-in that a public callback finishes. */
  proof?: CanonicalAdminProof
  /** Has to be the last `await` before each call to the provider. */
  check: EffectCheck
  /** Runs one write, see writeAsAdmin. */
  write: <T>(run: (db?: DbTransactionClient) => Promise<T>) => Promise<T>
}

/**
 * `admin` is absent for work of the system, which is not checked: the scheduled
 * synchronisation, the refresh for a running agent, and whatever completes a step
 * that cannot be taken back. `startedBy` is for the log and stays then.
 */
export type SubscriptionWork = {
  admin?: SubscriptionAdmin
  startedBy?: string
}

/** The work of a request with the session of an administrator. */
export function subscriptionWorkOf(req: Request): SubscriptionWork {
  const session = adminSessionOf(req)
  return {
    startedBy: session && adminActorText(actingAdmin(session)),
    admin: {
      proof: session?.proof,
      check: () => beforeAdminEffect(req),
      write: run => writeAsAdmin(req, run),
    },
  }
}

/** The work of a public callback. Its state says who started. */
export function subscriptionWorkStartedBy(
  startedBy: Exclude<EffectStarter, 'member'>
): SubscriptionWork {
  return {
    startedBy:
      startedBy === 'old_account'
        ? undefined
        : adminActorText({ namespace: startedBy.kind, id: startedBy.userId }),
    admin: {
      check: () => beforeEffectWithProof(startedBy),
      write: run => writeWithProof(startedBy, run),
    },
  }
}

/** The same work once it can only be completed: it no longer asks who is an administrator. */
export function completedBySystem<T extends SubscriptionWork>(work: T): T {
  return { ...work, admin: undefined }
}

/** One write of the administrator, or of the system where there is none. */
export function writeFor<T>(
  { admin }: SubscriptionWork,
  run: (db?: DbTransactionClient) => Promise<T>
): Promise<T> {
  return admin ? admin.write(run) : run()
}
