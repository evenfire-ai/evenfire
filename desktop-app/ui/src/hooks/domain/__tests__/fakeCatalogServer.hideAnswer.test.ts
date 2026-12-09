/**
 * The fake catalog's hide answer against the accounting control-api keeps:
 * every item sent comes back either hidden or rejected. The real producer
 * needs Postgres, so this pins its contract on the fake instead, through main's
 * own `prepareHideBatch` / `mapHideBatchResponse`, which refuse any other answer.
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import type { CatalogHideItem, ChatAuthorityScope } from '../../../../../src/types'
import { createFakeCatalogServer } from './__fixtures__/fakeCatalogServer'

const SCOPE: ChatAuthorityScope = { environmentKey: 'env-test', userId: 'user-a', teamId: 'team-1' }
const item = (chatId: string): CatalogHideItem => ({ agent: 'agent-a', chatId })

async function hide(server: ReturnType<typeof createFakeCatalogServer>, items: CatalogHideItem[]) {
  return server.hideSessions(SCOPE, SCOPE, items)
}

describe('fake catalog hide answer', () => {
  it('counts already hidden and repeated items as hidden and rejects only what does not fit', async () => {
    const server = createFakeCatalogServer()
    server.setHiddenLimit(2)
    await expect(hide(server, [item('k1')])).resolves.toEqual({
      status: 'ok',
      hidden: 1,
      rejected: [],
    })

    await expect(
      hide(server, [item('k1'), item('k2'), item('k2'), item('k3'), item('k3')])
    ).resolves.toEqual({
      status: 'ok',
      hidden: 3,
      rejected: [
        { index: 3, code: 'hidden_limit' },
        { index: 4, code: 'hidden_limit' },
      ],
    })
    expect(server.hiddenKeys().sort()).toEqual(['agent-a:k1', 'agent-a:k2'])
  })

  it('accounts for every item sent, whatever was hidden before and whatever the cap', async () => {
    const key = fc.constantFrom('k1', 'k2', 'k3', 'k4', 'k5')
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(key, { minLength: 1, maxLength: 8 }), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: 6 }),
        async (batches, limit) => {
          const server = createFakeCatalogServer()
          server.setHiddenLimit(limit)
          for (const batch of batches) {
            const result = await hide(server, batch.map(item))
            if (result.status !== 'ok') throw new Error(`unexpected ${result.status}`)
            expect(result.hidden + result.rejected.length).toBe(batch.length)
            const hiddenNow = new Set(server.hiddenKeys())
            const rejectedIndexes = new Set(result.rejected.map(entry => entry.index))
            batch.forEach((chatId, index) => {
              expect(hiddenNow.has(`agent-a:${chatId}`)).toBe(!rejectedIndexes.has(index))
            })
            expect(hiddenNow.size).toBeLessThanOrEqual(limit)
          }
        }
      )
    )
  })
})
