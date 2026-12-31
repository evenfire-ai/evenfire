import { AsyncLocalStorage } from 'node:async_hooks'
import type { AdminAccount } from '../identity/adminActor.js'

export type AdministrativeRequestContext = {
  operatorSub: string
  requestId: string | null
  /**
   * The administrator as the request was authenticated. Without it the operator
   * is an old administrator account.
   */
  actor?: AdminAccount
}

const storage = new AsyncLocalStorage<AdministrativeRequestContext>()

export function runWithAdministrativeRequestContext<T>(
  context: AdministrativeRequestContext,
  work: () => T
): T {
  return storage.run(context, work)
}

export function currentAdministrativeRequestContext(): AdministrativeRequestContext | null {
  return storage.getStore() ?? null
}
