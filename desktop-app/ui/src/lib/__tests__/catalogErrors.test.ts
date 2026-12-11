import { describe, expect, it } from 'vitest'
import { CATALOG_RETRY_AFTER_MAX_MS } from '@constants/sessionCatalog'
import { rateLimited } from '@hooks/domain/__tests__/__fixtures__/fakeCatalogServer'
import { catalogRetryAfterMs, isCatalogRateLimited } from '@lib/catalogErrors'

describe('catalogRetryAfterMs', () => {
  it('reads the wait main vetted for a 429', async () => {
    const error = await rateLimited('7')

    expect(isCatalogRateLimited(error)).toBe(true)
    expect(catalogRetryAfterMs(error)).toBe(7_000)
  })

  it('reports no wait when the 429 had no usable Retry-After', async () => {
    expect(catalogRetryAfterMs(await rateLimited())).toBeNull()
    expect(catalogRetryAfterMs(await rateLimited('0'))).toBeNull()
  })

  // Main caps the marker; the renderer does not count on it. The message is the
  // real producer's, with only the marker's number raised past the cap.
  it('caps a marker above five minutes', async () => {
    const produced = await rateLimited('7')
    const uncapped = new Error(
      produced.message.replace(/catalogRetryAfterMs=\d+$/, 'catalogRetryAfterMs=86400000')
    )

    expect(catalogRetryAfterMs(uncapped)).toBe(CATALOG_RETRY_AFTER_MAX_MS)
  })

  it.each([
    ['past 2^53', '9007199254740993'],
    ['past the largest double', '9'.repeat(400)],
  ])('caps a marker %s instead of reading it as no wait', async (_, digits) => {
    const produced = await rateLimited('7')
    const uncapped = new Error(
      produced.message.replace(/catalogRetryAfterMs=\d+$/, `catalogRetryAfterMs=${digits}`)
    )

    expect(catalogRetryAfterMs(uncapped)).toBe(CATALOG_RETRY_AFTER_MAX_MS)
  })
})
