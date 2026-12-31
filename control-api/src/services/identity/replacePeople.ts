import type { DbTransactionClient } from '../../db.js'
import { type EffectStarter, writeWithProof } from './adminEffect.js'
import { IdentityBusyError } from './principalLocks.js'

const ATTEMPTS = 3

/** Who gains or loses something when `wanted` replaces `current`. */
function changedUserIds(current: string[], wanted: string[]): string[] {
  const idsOf = (list: string[]) => new Set(list.map(id => id.trim().toLowerCase()).filter(Boolean))
  const [before, after] = [idsOf(current), idsOf(wanted)]
  return [...new Set([...before, ...after])].filter(id => before.has(id) !== after.has(id))
}

/**
 * Replaces the list of people who have something, and with it their rights.
 * Everybody whom that changes is locked first, and who loses it is only known from
 * the list before the transaction. So `replace` gets the transaction and that list.
 * When it finds another list after the locks, it writes nothing and throws the error
 * that `isOtherList` knows, and the next attempt reads the list again.
 *
 * An old account locks nobody: its list is not read, and `replace` gets nothing.
 */
export async function replacePeople<T>(
  startedBy: EffectStarter,
  wanted: string[],
  list: {
    /** Everybody who is on the list, also somebody who is retired. */
    read: () => Promise<string[]>
    replace: (...within: [{ db: DbTransactionClient; expectedUserIds: string[] }?]) => Promise<T>
    isOtherList: (error: unknown) => boolean
  }
): Promise<T> {
  if (typeof startedBy === 'string') return writeWithProof(startedBy, () => list.replace())
  for (let attempt = 1; ; attempt += 1) {
    const expectedUserIds = await list.read()
    try {
      return await writeWithProof(startedBy, db => list.replace(db && { db, expectedUserIds }), {
        population: false,
        userIds: changedUserIds(expectedUserIds, wanted),
      })
    } catch (error) {
      if (!list.isOtherList(error)) throw error
      if (attempt === ATTEMPTS) throw new IdentityBusyError(error)
    }
  }
}
