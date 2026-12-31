import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * What an administrator's request has checked: its write to the database, or its
 * call to something outside.
 */
export type AdminEffectMark = 'database' | 'outside'

const marksOfRequest = new AsyncLocalStorage<Set<AdminEffectMark>>()

/** Runs one request. What is marked inside ends up in `marks` and nowhere else. */
export function collectAdminEffectMarks<T>(marks: Set<AdminEffectMark>, work: () => T): T {
  return marksOfRequest.run(marks, work)
}

/** Only after the check has passed. Outside of a declared route nobody asks for the mark. */
export function markAdminEffect(mark: AdminEffectMark): void {
  marksOfRequest.getStore()?.add(mark)
}
