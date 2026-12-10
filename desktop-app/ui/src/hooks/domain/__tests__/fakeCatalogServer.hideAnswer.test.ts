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

/**
 * The precedence the fake claims for control-api, item by item in batch order:
 * an invalid item is main's `invalid_item`; a key already hidden (before, or
 * earlier in the batch) counts as hidden and takes no room; a new key is hidden
 * while the user is under the cap, else `hidden_limit`.
 */
function expectedAnswer(before: Set<string>, limit: number, batch: unknown[]) {
  const hidden = new Set(before)
  const rejected: Array<{ index: number; code: string }> = []
  let count = 0
  batch.forEach((entry, index) => {
    const valid =
      entry !== null &&
      typeof entry === 'object' &&
      (entry as CatalogHideItem).chatId !== '' &&
      (entry as CatalogHideItem).agent !== ''
    if (!valid) {
      rejected.push({ index, code: 'invalid_item' })
      return
    }
    const k = `${(entry as CatalogHideItem).agent}:${(entry as CatalogHideItem).chatId}`
    if (!hidden.has(k) && hidden.size < limit) hidden.add(k)
    if (hidden.has(k)) count += 1
    else rejected.push({ index, code: 'hidden_limit' })
  })
  return { result: { status: 'ok' as const, hidden: count, rejected }, hidden }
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
    // Main rejects an invalid item itself (`prepareHideBatch`) and sends the rest.
    const entry = fc.oneof(
      { weight: 5, arbitrary: key.map(item) },
      { weight: 1, arbitrary: fc.constantFrom<unknown>(null, { agent: 'agent-a', chatId: '' }) }
    )
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(entry, { minLength: 1, maxLength: 8 }), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: 6 }),
        async (batches, limit) => {
          const server = createFakeCatalogServer()
          server.setHiddenLimit(limit)
          for (const batch of batches) {
            const expected = expectedAnswer(new Set(server.hiddenKeys()), limit, batch)
            const result = await server.hideSessions(SCOPE, SCOPE, batch)
            expect(result).toEqual(expected.result)
            expect(new Set(server.hiddenKeys())).toEqual(expected.hidden)
            if (result.status !== 'ok') throw new Error(`unexpected ${result.status}`)
            expect(result.hidden + result.rejected.length).toBe(batch.length)
            expect(server.hiddenKeys().length).toBeLessThanOrEqual(limit)
          }
        }
      )
    )
  })
})
