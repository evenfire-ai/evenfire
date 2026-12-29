import { expect, it } from 'vitest'
import { open } from 'node:fs/promises'

// testSupport/rendererStoreDurability.ts removes the flush from files that have
// a DOM. This file has none, like the durability tests under src/.
it('keeps the real flush in a test without a DOM', async () => {
  const handle = await open(process.execPath, 'r')
  await handle.close()
  // Only the real call reaches the closed descriptor.
  await expect(handle.sync()).rejects.toMatchObject({ code: 'EBADF' })
})
