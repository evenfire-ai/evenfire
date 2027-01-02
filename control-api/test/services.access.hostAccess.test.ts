/**
 * What the Host access functions do around their queries: which inputs they refuse
 * without asking the database, and how they read the rows. The database is the
 * reference model; `services.access.hostAccess.realPostgres.integration.test.ts`
 * holds that model equal to the real queries over the same cases.
 */
import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import {
  HOST_ACCESS_OF_USER_SQL,
  HOST_ACCESS_SQL,
  hostAccessOf,
  isHostAccessAllowed,
  resolveHostAccess,
} from '../src/services/access/hostAccess.js'
import {
  HOST,
  HOST_ACCESS_CASES,
  type HostAccessState,
  hostAccessQueryResult,
  hostAccessQuestions,
  hostAccessStateArb,
  referenceHostAccess,
  referenceHostAccessOf,
} from './fixtures/hostAccessModel.js'

function modelDb(state: HostAccessState) {
  return {
    query: vi.fn(async (text: string, values?: unknown[]) => {
      const expected = values?.length === 2 ? HOST_ACCESS_SQL : HOST_ACCESS_OF_USER_SQL
      if (text !== expected) throw new Error(`unexpected query: ${text}`)
      return hostAccessQueryResult(state, values)
    }),
  }
}

describe('resolveHostAccess', () => {
  it.each(HOST_ACCESS_CASES)('$name', async c => {
    expect(referenceHostAccess(c.state, c.userId, c.hostRef)).toEqual(c.expected)
    const db = modelDb(c.state)
    expect(await resolveHostAccess(db, c.userId, c.hostRef)).toEqual(c.expected)
    expect(db.query).toHaveBeenCalledTimes(c.queries ? 1 : 0)
  })

  it('agrees with the reference model over generated states, in one query each', async () => {
    await fc.assert(
      fc.asyncProperty(hostAccessStateArb, async state => {
        for (const { userId, hostRef } of hostAccessQuestions(state)) {
          const db = modelDb(state)
          expect(await resolveHostAccess(db, userId, hostRef)).toEqual(
            referenceHostAccess(state, userId, hostRef)
          )
          expect(db.query).toHaveBeenCalledTimes(1)
        }
      })
    )
  })
})

describe('hostAccessOf', () => {
  it('lists, in one query, what the reference model allows over generated states', async () => {
    await fc.assert(
      fc.asyncProperty(hostAccessStateArb, async state => {
        for (const { userId } of hostAccessQuestions(state)) {
          const db = modelDb(state)
          expect(await hostAccessOf(db, userId)).toEqual(referenceHostAccessOf(state, userId))
          expect(db.query).toHaveBeenCalledTimes(1)
        }
      })
    )
  })

  it.each(HOST_ACCESS_CASES.filter(c => c.name.startsWith('a user id that is not')))(
    'lists none without a query for $name',
    async ({ state, userId }) => {
      const db = modelDb(state)
      expect(await hostAccessOf(db, userId)).toEqual(new Map())
      expect(db.query).not.toHaveBeenCalled()
    }
  )
})

it('rejects when the query fails instead of reporting no access', async () => {
  const failure = new Error('connection terminated')
  const db = { query: vi.fn().mockRejectedValue(failure) }
  const { userId } = HOST_ACCESS_CASES[0]
  await expect(resolveHostAccess(db, userId, HOST)).rejects.toBe(failure)
  await expect(hostAccessOf(db, userId)).rejects.toBe(failure)
})

describe('isHostAccessAllowed', () => {
  const teams = [{ teamId: 'a1111111-1111-4111-8111-111111111111' }]
  it.each([
    [{ direct: false, teams: [] }, false],
    [{ direct: true, teams: [] }, true],
    [{ direct: false, teams }, true],
    [{ direct: true, teams }, true],
  ])('%j → %s', (access, allowed) => {
    expect(isHostAccessAllowed(access)).toBe(allowed)
  })
})
